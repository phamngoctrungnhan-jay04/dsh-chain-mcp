// @ts-check
/**
 * chain-policy.yaml: the one file a user writes to put an MCP server behind the dsh-chain-mcp plugins.
 * It names the MCP server, classifies each of its tools, describes its two-step write (prepare, then
 * commit), and says how to confirm a commit on-chain. Every tool of that server that the policy does
 * not list is treated as unknown and denied.
 */
import { readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/** @typedef {'read' | 'prepare' | 'commit' | 'forbidden'} ToolClass */
/** @typedef {'email' | 'phone' | 'apiKey' | 'mnemonic' | 'privateKey' | 'jwt'} RedactKind */

/**
 * @typedef {object} ToolRule
 * @property {ToolClass} class
 * @property {string} [reason] - shown to the model when a forbidden tool is denied
 * @property {string} [onchain] - name of the `onchain` entry that confirms this change after commit
 * @property {RedactKind[]} redact - what to mask in this tool's results
 */

/**
 * @typedef {object} PollSpec
 * @property {string} tool - raw name of a `read` tool of the same server
 * @property {Record<string, unknown>} args - arguments; the string `{target}` is replaced by the target id
 * @property {string} statusPath - where the status sits in the read tool's JSON result
 * @property {string[]} done - statuses that mean the change is on-chain
 * @property {string[]} failed - statuses that mean it will not get there
 * @property {number} everyMs
 * @property {number} timeoutMs
 */

/**
 * @typedef {object} OnchainSpec
 * @property {string} targetPath - where the changed object's id sits in the commit result
 * @property {PollSpec} poll
 * @property {{ objectPath?: string, digestPath?: string }} proof - where the read result holds chain ids
 */

/**
 * @typedef {object} Policy
 * @property {string} source
 * @property {string} server
 * @property {{ network: string, graphql?: string, allowMainnetWrites: boolean, explorer?: string, explorerObject?: string }} chain
 * @property {{ commit: string, idArg: string, prepared: { idPath: string, summaryPath: string, expiresPath?: string } } | undefined} twoStep
 * @property {{ maxCommitsPerTurn: number }} limits
 * @property {Record<string, ToolRule>} tools
 * @property {Record<string, OnchainSpec>} onchain
 */

const CLASSES = /** @type {const} */ (['read', 'prepare', 'commit', 'forbidden'])
const REDACT_KINDS = /** @type {const} */ (['email', 'phone', 'apiKey', 'mnemonic', 'privateKey', 'jwt'])
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/** Thrown with every problem found, so a user fixes the file in one pass. */
export class PolicyError extends Error {
  /** @param {string} source @param {string[]} problems */
  constructor(source, problems) {
    super(`${source} is invalid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`)
    this.name = 'PolicyError'
    this.problems = problems
  }
}

/**
 * Parse and validate a policy document.
 * @param {string} text - YAML
 * @param {string} [source] - file name for error messages
 * @returns {Policy}
 */
export function parsePolicy(text, source = 'chain-policy.yaml') {
  /** @type {string[]} */
  const problems = []
  let raw
  try {
    raw = parseYaml(text)
  } catch (error) {
    throw new PolicyError(source, [`not valid YAML: ${error instanceof Error ? error.message : String(error)}`])
  }
  if (!isObject(raw)) throw new PolicyError(source, ['the document must be a mapping'])

  const server = typeof raw.server === 'string' && SERVER_NAME.test(raw.server) ? raw.server : ''
  if (!server) problems.push('`server` must be the MCP server name (letters, digits, - and _, at most 32)')

  const chain = readChain(raw.chain, problems)
  const limits = readLimits(raw.limits, problems)
  const tools = readTools(raw.tools, problems)
  const onchain = readOnchain(raw.onchain, tools, problems)
  const twoStep = readTwoStep(raw.twoStep, tools, problems)

  for (const [name, rule] of Object.entries(tools)) {
    if (rule.onchain !== undefined && !(rule.onchain in onchain)) {
      problems.push(`tools.${name}.onchain names "${rule.onchain}", which is not under \`onchain\``)
    }
    if (rule.onchain !== undefined && rule.class !== 'prepare') {
      problems.push(`tools.${name}.onchain is only meaningful on a \`prepare\` tool`)
    }
  }
  if (problems.length > 0) throw new PolicyError(source, problems)
  return { source, server, chain, twoStep, limits, tools, onchain }
}

/**
 * Read a policy file from disk.
 * @param {string} path
 * @returns {Promise<Policy>}
 */
export async function loadPolicy(path) {
  return parsePolicy(await readFile(path, 'utf8'), path)
}

/**
 * How the policy sees a tool by its DSH name (`mcp__<server>__<raw>`).
 * `managed` is false for tools of other servers or DSH's own tools, which this policy leaves alone.
 * @param {Policy} policy
 * @param {string} toolName
 * @returns {{ managed: false } | { managed: true, raw: string, rule: ToolRule | undefined }}
 */
export function classify(policy, toolName) {
  const prefix = `mcp__${policy.server}__`
  if (!toolName.startsWith(prefix)) return { managed: false }
  const raw = toolName.slice(prefix.length)
  return { managed: true, raw, rule: Object.hasOwn(policy.tools, raw) ? policy.tools[raw] : undefined }
}

/** @param {Policy} policy @param {string} raw */
export function toolName(policy, raw) {
  return `mcp__${policy.server}__${raw}`
}

/** @param {Policy} policy */
export function isMainnet(policy) {
  return /mainnet/i.test(policy.chain.network)
}

/**
 * Read a value at a small JSONPath subset: `$`, `.key`, `['key']` and `[index]`.
 * @param {unknown} value
 * @param {string} path
 * @returns {unknown}
 */
export function getPath(value, path) {
  if (!path.startsWith('$')) throw new Error(`path must start with $: ${path}`)
  const steps = [...path.slice(1).matchAll(/\.([A-Za-z_$][\w$-]*)|\[(\d+)\]|\['([^']*)'\]/g)]
  const consumed = steps.map((step) => step[0]).join('')
  if (consumed !== path.slice(1)) throw new Error(`unsupported path: ${path}`)
  let current = value
  for (const step of steps) {
    if (current === null || current === undefined) return undefined
    const key = step[1] ?? step[3] ?? Number(step[2])
    current = /** @type {Record<string | number, unknown>} */ (current)[key]
  }
  return current
}

/**
 * Replace `{name}` placeholders in every string of a JSON-like value.
 * @template T
 * @param {T} value
 * @param {Record<string, string>} vars
 * @returns {T}
 */
export function fillTemplate(value, vars) {
  if (typeof value === 'string') {
    return /** @type {T} */ (value.replace(/\{(\w+)\}/g, (whole, name) => (name in vars ? vars[name] : whole)))
  }
  if (Array.isArray(value)) return /** @type {T} */ (value.map((item) => fillTemplate(item, vars)))
  if (isObject(value)) {
    return /** @type {T} */ (Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillTemplate(item, vars)])))
  }
  return value
}

/**
 * `500ms`, `3s`, `2m`, or a number of milliseconds.
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function parseDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value !== 'string') return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m)$/.exec(value.trim())
  if (!match) return undefined
  const amount = Number(match[1])
  return match[2] === 'ms' ? amount : match[2] === 's' ? amount * 1000 : amount * 60_000
}

/**
 * The JSON an MCP tool returned, from a DSH tool result: the MCP `structuredContent` when the
 * server sent one, else the first text block that parses as JSON. `undefined` for failed results.
 * @param {{ isError?: boolean, value?: unknown, content?: Array<{ type?: string, text?: string }> } | undefined} result
 * @returns {unknown}
 */
export function resultJson(result) {
  if (!result || result.isError) return undefined
  const structured = isObject(result.value) ? result.value.structuredContent : undefined
  if (structured !== undefined && structured !== null) return structured
  for (const block of result.content ?? []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      return JSON.parse(block.text)
    } catch {
      // not JSON; try the next block
    }
  }
  return undefined
}

/**
 * @typedef {object} PreparedChange
 * @property {string} tool - raw name of the prepare tool
 * @property {unknown} args
 * @property {string} summary
 * @property {number | undefined} expiresAt - epoch ms
 * @property {boolean} committed - a later commit of this id succeeded
 */

/**
 * Rebuild the prepared changes of a conversation from the messages the model saw (DSH's
 * `session.deriveMessages()`), which the session log reconstructs on resume. Plugins that keep
 * prepared ids in memory use it after a restart, so a resumed session does not lose them. Only
 * successful prepare results count; a successful commit marks its id committed.
 * @param {Policy} policy
 * @param {ReadonlyArray<any> | undefined} messages
 * @returns {Map<string, PreparedChange>}
 */
export function preparedFromMessages(policy, messages) {
  /** @type {Map<string, PreparedChange>} */
  const prepared = new Map()
  const twoStep = policy.twoStep
  if (!twoStep || !Array.isArray(messages)) return prepared
  /** @type {Map<string, { raw: string, rule: ToolRule, args: unknown }>} */
  const calls = new Map()
  for (const message of messages) {
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || typeof block.name !== 'string') continue
        const seen = classify(policy, block.name)
        if (seen.managed && seen.rule) calls.set(block.id, { raw: seen.raw, rule: seen.rule, args: parseArguments(block.arguments) })
      }
      continue
    }
    if (message?.role !== 'tool') continue
    const call = calls.get(message.source?.callId ?? message.toolCallId)
    const blocks = Array.isArray(message.content) ? message.content : []
    if (!call || message.isError === true || /^Error:/.test(blocks[0]?.text ?? '')) continue
    if (call.rule.class === 'prepare') {
      const json = resultJson({ content: blocks })
      const id = getPath(json, twoStep.prepared.idPath)
      if (typeof id !== 'string' || !id) continue
      const summary = getPath(json, twoStep.prepared.summaryPath)
      const expires = twoStep.prepared.expiresPath ? getPath(json, twoStep.prepared.expiresPath) : undefined
      const expiresAt = typeof expires === 'string' || typeof expires === 'number' ? new Date(expires).getTime() : undefined
      prepared.set(id, {
        tool: call.raw,
        args: call.args,
        summary: typeof summary === 'string' && summary ? summary : `${call.raw} ${JSON.stringify(call.args)}`,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
        committed: false,
      })
    } else if (call.rule.class === 'commit') {
      const id = /** @type {Record<string, unknown> | null} */ (call.args && typeof call.args === 'object' ? call.args : null)?.[twoStep.idArg]
      const entry = typeof id === 'string' ? prepared.get(id) : undefined
      if (entry) entry.committed = true
    }
  }
  return prepared
}

/** @param {unknown} raw */
function parseArguments(raw) {
  if (typeof raw !== 'string') return raw ?? {}
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return raw
  }
}

/** File names looked up in a workspace, in order. */
export const WORKSPACE_POLICY_FILES = ['chain-policy.yaml', '.dsh/chain-policy.yaml']

/**
 * @typedef {{ policy: Policy, key: string } | { error: string, key: string } | { none: true, key: string }} Resolution
 */

/**
 * Where each plugin gets its policy. A fixed path (plugin config or DSH_CHAIN_POLICY) applies to every
 * conversation. Without one, the policy is the `chain-policy.yaml` of the conversation's workspace
 * (`agent.session.header.cwd`), so a person only drops the file next to AGENTS.md — no terminal, no
 * configuration. Files are re-read when they change.
 * @param {{ path?: string, files?: string[] }} [options]
 */
export function createPolicyResolver(options = {}) {
  /** @type {Map<string, { mtimeMs: number, value: Resolution }>} */
  const cache = new Map()
  const files = options.files ?? WORKSPACE_POLICY_FILES

  /** @param {string} file @returns {Resolution | undefined} undefined when the file does not exist */
  function read(file) {
    let mtimeMs
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      return undefined
    }
    const cached = cache.get(file)
    if (cached && cached.mtimeMs === mtimeMs) return cached.value
    /** @type {Resolution} */
    let value
    try {
      value = { policy: loadPolicySync(file), key: file }
    } catch (error) {
      value = { error: error instanceof Error ? error.message : String(error), key: file }
    }
    cache.set(file, { mtimeMs, value })
    return value
  }

  /**
   * @param {any} [agent]
   * @returns {Resolution}
   */
  function resolve(agent) {
    if (options.path) return read(options.path) ?? { error: `policy file not found: ${options.path}`, key: options.path }
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd !== 'string' || !cwd) return { none: true, key: '' }
    for (const name of files) {
      const found = read(join(cwd, name))
      if (found) return found
    }
    return { none: true, key: cwd }
  }

  return { resolve, fixed: Boolean(options.path) }
}

/**
 * One plugin engine per policy, created on demand and replaced when the policy file changes.
 * @template E
 * @param {(policy: Policy) => E} create
 * @param {{ path?: string, files?: string[] }} [options]
 */
export function scopedEngines(create, options = {}) {
  const resolver = createPolicyResolver(options)
  /** @type {Map<string, { policy: Policy, engine: E }>} */
  const engines = new Map()
  return {
    resolver,
    /**
     * @param {any} [agent]
     * @returns {{ engine: E, policy: Policy } | { error: string } | undefined} undefined: no policy for this conversation
     */
    forAgent(agent) {
      const resolved = resolver.resolve(agent)
      if ('error' in resolved) return { error: resolved.error }
      if ('none' in resolved) return undefined
      let entry = engines.get(resolved.key)
      if (!entry || entry.policy !== resolved.policy) {
        entry = { policy: resolved.policy, engine: create(resolved.policy) }
        engines.set(resolved.key, entry)
      }
      return entry
    },
  }
}

/**
 * Synchronous variant of `loadPolicy`, for plugin `apply` functions.
 * @param {string} path
 * @returns {Policy}
 */
export function loadPolicySync(path) {
  return parsePolicy(readFileSync(path, 'utf8'), path)
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value */
function isPath(value) {
  return typeof value === 'string' && value.startsWith('$')
}

/** @param {unknown} raw @param {string[]} problems */
function readChain(raw, problems) {
  if (!isObject(raw)) {
    problems.push('`chain` is required; set at least chain.network, for example "sui-testnet"')
    return { network: '', allowMainnetWrites: false }
  }
  const network = typeof raw.network === 'string' && raw.network.trim() ? raw.network.trim() : ''
  if (!network) problems.push('chain.network is required, for example "sui-testnet"')
  const graphql = raw.graphql
  if (graphql !== undefined && !(typeof graphql === 'string' && /^https?:\/\//.test(graphql))) {
    problems.push('chain.graphql must be an http(s) URL')
  }
  const explorer = raw.explorer
  if (explorer !== undefined && !(typeof explorer === 'string' && explorer.includes('{digest}'))) {
    problems.push('chain.explorer must be a URL with a {digest} placeholder')
  }
  const explorerObject = raw.explorerObject
  if (explorerObject !== undefined && !(typeof explorerObject === 'string' && explorerObject.includes('{object}'))) {
    problems.push('chain.explorerObject must be a URL with an {object} placeholder')
  }
  if (raw.allowMainnetWrites !== undefined && typeof raw.allowMainnetWrites !== 'boolean') {
    problems.push('chain.allowMainnetWrites must be true or false')
  }
  return {
    network,
    ...(typeof graphql === 'string' ? { graphql } : {}),
    allowMainnetWrites: raw.allowMainnetWrites === true,
    ...(typeof explorer === 'string' ? { explorer } : {}),
    ...(typeof explorerObject === 'string' ? { explorerObject } : {}),
  }
}

/** @param {unknown} raw @param {string[]} problems */
function readLimits(raw, problems) {
  const limits = { maxCommitsPerTurn: 3 }
  if (raw === undefined) return limits
  if (!isObject(raw)) {
    problems.push('`limits` must be a mapping')
    return limits
  }
  if (raw.maxCommitsPerTurn !== undefined) {
    if (Number.isInteger(raw.maxCommitsPerTurn) && raw.maxCommitsPerTurn >= 1) limits.maxCommitsPerTurn = raw.maxCommitsPerTurn
    else problems.push('limits.maxCommitsPerTurn must be a whole number of at least 1')
  }
  return limits
}

/** @param {unknown} raw @param {string[]} problems @returns {Record<string, ToolRule>} */
function readTools(raw, problems) {
  if (!isObject(raw) || Object.keys(raw).length === 0) {
    problems.push('`tools` must list at least one tool of the server')
    return {}
  }
  /** @type {Record<string, ToolRule>} */
  const tools = {}
  for (const [name, value] of Object.entries(raw)) {
    const rule = isObject(value) ? value : {}
    if (!CLASSES.includes(rule.class)) {
      problems.push(`tools.${name}.class must be one of ${CLASSES.join(', ')}`)
      continue
    }
    const redact = rule.redact === undefined ? [] : rule.redact
    if (!Array.isArray(redact) || redact.some((kind) => !REDACT_KINDS.includes(kind))) {
      problems.push(`tools.${name}.redact must be a list of ${REDACT_KINDS.join(', ')}`)
    }
    if (rule.onchain !== undefined && typeof rule.onchain !== 'string') problems.push(`tools.${name}.onchain must be a name`)
    tools[name] = {
      class: rule.class,
      ...(typeof rule.reason === 'string' ? { reason: rule.reason } : {}),
      ...(typeof rule.onchain === 'string' ? { onchain: rule.onchain } : {}),
      redact: Array.isArray(redact) ? redact.filter((kind) => REDACT_KINDS.includes(kind)) : [],
    }
  }
  return tools
}

/**
 * @param {unknown} raw @param {Record<string, ToolRule>} tools @param {string[]} problems
 * @returns {Record<string, OnchainSpec>}
 */
function readOnchain(raw, tools, problems) {
  if (raw === undefined) return {}
  if (!isObject(raw)) {
    problems.push('`onchain` must be a mapping of named confirmation rules')
    return {}
  }
  /** @type {Record<string, OnchainSpec>} */
  const specs = {}
  for (const [name, value] of Object.entries(raw)) {
    const where = `onchain.${name}`
    if (!isObject(value)) {
      problems.push(`${where} must be a mapping`)
      continue
    }
    if (!isPath(value.targetPath)) problems.push(`${where}.targetPath must be a path like $.voucher.voucherId`)
    const poll = isObject(value.poll) ? value.poll : undefined
    if (!poll) {
      problems.push(`${where}.poll is required`)
      continue
    }
    if (typeof poll.tool !== 'string' || tools[poll.tool]?.class !== 'read') {
      problems.push(`${where}.poll.tool must name a \`read\` tool listed under \`tools\``)
    }
    if (!isPath(poll.statusPath)) problems.push(`${where}.poll.statusPath must be a path like $.publishStatus`)
    const done = Array.isArray(poll.done) ? poll.done.filter((status) => typeof status === 'string') : []
    if (done.length === 0) problems.push(`${where}.poll.done must list at least one status`)
    const failed = Array.isArray(poll.failed) ? poll.failed.filter((status) => typeof status === 'string') : []
    const everyMs = parseDuration(poll.every ?? '3s')
    const timeoutMs = parseDuration(poll.timeout ?? '45s')
    if (everyMs === undefined || everyMs < 250) problems.push(`${where}.poll.every must be a duration of at least 250ms`)
    if (timeoutMs === undefined || timeoutMs < 1000) problems.push(`${where}.poll.timeout must be a duration of at least 1s`)
    const proof = isObject(value.proof) ? value.proof : {}
    for (const key of ['objectPath', 'digestPath']) {
      if (proof[key] !== undefined && !isPath(proof[key])) problems.push(`${where}.proof.${key} must be a path`)
    }
    specs[name] = {
      targetPath: String(value.targetPath),
      poll: {
        tool: String(poll.tool),
        args: isObject(poll.args) ? poll.args : {},
        statusPath: String(poll.statusPath),
        done,
        failed,
        everyMs: everyMs ?? 3000,
        timeoutMs: timeoutMs ?? 45_000,
      },
      proof: {
        ...(isPath(proof.objectPath) ? { objectPath: proof.objectPath } : {}),
        ...(isPath(proof.digestPath) ? { digestPath: proof.digestPath } : {}),
      },
    }
  }
  return specs
}

/** @param {unknown} raw @param {Record<string, ToolRule>} tools @param {string[]} problems */
function readTwoStep(raw, tools, problems) {
  const commits = Object.entries(tools).filter(([, rule]) => rule.class === 'commit').map(([name]) => name)
  if (raw === undefined) {
    if (commits.length > 0) problems.push('a `commit` tool needs a `twoStep` section that describes it')
    return undefined
  }
  if (!isObject(raw)) {
    problems.push('`twoStep` must be a mapping')
    return undefined
  }
  if (typeof raw.commit !== 'string' || tools[raw.commit]?.class !== 'commit') {
    problems.push('twoStep.commit must name the tool listed with class `commit`')
  }
  if (commits.length !== 1) problems.push('exactly one tool must have class `commit`')
  const prepared = isObject(raw.prepared) ? raw.prepared : {}
  if (!isPath(prepared.idPath)) problems.push('twoStep.prepared.idPath must be a path like $.confirmationId')
  if (!isPath(prepared.summaryPath)) problems.push('twoStep.prepared.summaryPath must be a path like $.summary')
  if (prepared.expiresPath !== undefined && !isPath(prepared.expiresPath)) problems.push('twoStep.prepared.expiresPath must be a path')
  const idArg = typeof raw.idArg === 'string' && raw.idArg ? raw.idArg : ''
  if (!idArg) problems.push('twoStep.idArg must name the commit argument that carries the prepared id')
  return {
    commit: String(raw.commit),
    idArg,
    prepared: {
      idPath: String(prepared.idPath),
      summaryPath: String(prepared.summaryPath),
      ...(isPath(prepared.expiresPath) ? { expiresPath: String(prepared.expiresPath) } : {}),
    },
  }
}
