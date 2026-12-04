// @ts-check
/**
 * dsh-chain-sensor: a commit returning "done" only means the system accepted the change. For a
 * change the policy marks `onchain`, this plugin waits until the system reports it on-chain (or
 * failed, or the wait times out), reads the chain itself when the system exposes an object id or a
 * transaction digest, and appends one verdict to the commit result. That verdict is what the model
 * sees and what the session log records, so "done" can be checked, not just claimed.
 *
 * It never writes: it only calls the policy's `read` tool for the change and the chain's GraphQL.
 * Failed or denied commits are left alone.
 */
import { classify, fillTemplate, getPath, preparedFromMessages, resultJson, scopedEngines } from '../../policy/src/index.js'

export const name = 'dsh-chain-sensor'
export const inject = ['tools']

/** @typedef {import('@dsh-chain-mcp/policy').Policy} Policy */
/** @typedef {import('@dsh-chain-mcp/policy').OnchainSpec} OnchainSpec */
/** @typedef {{ name: string, arguments: unknown, agent?: object, signal?: AbortSignal }} Exec */
/** @typedef {{ isError?: boolean, value?: unknown, content?: Array<{ type?: string, text?: string }> }} Result */
/** @typedef {(call: { agent?: object, tool: string, args: Record<string, unknown>, signal?: AbortSignal }) => Promise<Result>} CallTool */

/**
 * @typedef {object} Verdict
 * @property {'CONFIRMED' | 'FAILED' | 'NOT_CONFIRMED' | 'CANCELLED' | 'UNKNOWN_TARGET'} verdict
 * @property {'L1' | 'L2' | undefined} level - L1: the system reports it on-chain; L2: the chain confirms it
 * @property {string | undefined} target
 * @property {string | undefined} status - last status the read tool reported
 * @property {number} waitedMs
 * @property {string | undefined} object
 * @property {string | undefined} objectType
 * @property {string | undefined} digest
 * @property {string | number | undefined} checkpoint
 * @property {string | undefined} chainError
 */

/**
 * @param {Policy} policy
 * @param {{ callTool: CallTool, fetch?: typeof fetch, now?: () => number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }} deps
 */
export function createSensor(policy, deps) {
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? defaultSleep
  const fetchImpl = deps.fetch ?? globalThis.fetch
  /** @type {WeakMap<object, Map<string, string>>} prepared id → raw prepare tool, per agent */
  const preparedBy = new WeakMap()
  /** @type {Map<string, string>} */
  const detached = new Map()

  /** @param {object | undefined} agent */
  function idsOf(agent) {
    if (!agent) return detached
    let ids = preparedBy.get(agent)
    if (!ids) preparedBy.set(agent, (ids = new Map()))
    return ids
  }

  /**
   * `tools/post-execute`.
   * @template {{ kind: string, content?: Array<{ type: string, text?: string }> }} D
   * @param {Exec} exec
   * @param {Result} result
   * @param {() => Promise<D>} next
   * @returns {Promise<D>}
   */
  async function postExecute(exec, result, next) {
    const decision = await next()
    const seen = classify(policy, exec.name)
    if (!seen.managed || !seen.rule || !policy.twoStep || result.isError || decision.kind !== 'accept') return decision

    if (seen.rule.class === 'prepare') {
      if (!seen.rule.onchain) return decision
      const id = getPath(resultJson(result), policy.twoStep.prepared.idPath)
      if (typeof id === 'string' && id) idsOf(exec.agent).set(id, seen.raw)
      return decision
    }
    if (seen.rule.class !== 'commit') return decision

    const args = /** @type {Record<string, unknown>} */ (exec.arguments ?? {})
    const id = args[policy.twoStep.idArg]
    // After a restart the in-memory map is empty; the conversation DSH rebuilt from the log still has the prepare.
    const agent = /** @type {any} */ (exec.agent)
    const preparer =
      typeof id === 'string'
        ? (idsOf(exec.agent).get(id) ?? preparedFromMessages(policy, agent?.session?.deriveMessages?.()).get(id)?.tool)
        : undefined
    const specName = preparer ? policy.tools[preparer]?.onchain : undefined
    if (!preparer || !specName) return decision
    const spec = policy.onchain[specName]

    const target = getPath(resultJson(result), spec.targetPath)
    const verdict =
      typeof target === 'string' && target
        ? await watch(spec, target, exec)
        : blankVerdict('UNKNOWN_TARGET', undefined)
    const content = [...(decision.content ?? result.content ?? []), { type: 'text', text: render(verdict, preparer, spec) + stale(verdict, spec) }]
    return /** @type {D} */ ({ ...decision, content })
  }

  /**
   * Poll the read tool until a done or failed status, the timeout, or cancellation.
   * @param {OnchainSpec} spec @param {string} target @param {Exec} exec
   * @returns {Promise<Verdict>}
   */
  async function watch(spec, target, exec) {
    const started = now()
    const args = fillTemplate(spec.poll.args, { target })
    /** @type {unknown} */
    let lastJson
    /** @type {string | undefined} */
    let status
    for (;;) {
      if (exec.signal?.aborted) return { ...blankVerdict('CANCELLED', target), status, waitedMs: now() - started }
      const read = await deps.callTool({ agent: exec.agent, tool: spec.poll.tool, args, signal: exec.signal })
      if (!read.isError) {
        lastJson = resultJson(read)
        const value = getPath(lastJson, spec.poll.statusPath)
        status = typeof value === 'string' ? value : value === undefined ? undefined : String(value)
      }
      const waitedMs = now() - started
      if (status !== undefined && spec.poll.done.includes(status)) {
        return { ...blankVerdict('CONFIRMED', target), level: 'L1', status, waitedMs, ...(await proveOnChain(spec, lastJson, exec.signal)) }
      }
      if (status !== undefined && spec.poll.failed.includes(status)) return { ...blankVerdict('FAILED', target), status, waitedMs }
      if (waitedMs + spec.poll.everyMs > spec.poll.timeoutMs) return { ...blankVerdict('NOT_CONFIRMED', target), status, waitedMs }
      try {
        await sleep(spec.poll.everyMs, exec.signal)
      } catch {
        return { ...blankVerdict('CANCELLED', target), status, waitedMs: now() - started }
      }
    }
  }

  /**
   * Read the chain directly for the ids the system reported. Raises the level to L2 only when the
   * chain itself shows the object or a successful transaction.
   * @param {OnchainSpec} spec @param {unknown} readJson @param {AbortSignal | undefined} signal
   */
  async function proveOnChain(spec, readJson, signal) {
    const object = spec.proof.objectPath ? asString(getPath(readJson, spec.proof.objectPath)) : undefined
    const digest = spec.proof.digestPath ? asString(getPath(readJson, spec.proof.digestPath)) : undefined
    /** @type {Partial<Verdict>} */
    const found = { object, digest }
    if (!policy.chain.graphql || (!object && !digest)) return found
    const fields = [
      digest ? `transaction(digest: ${JSON.stringify(digest)}) { effects { status checkpoint { sequenceNumber } } }` : '',
      object ? `object(address: ${JSON.stringify(object)}) { asMoveObject { contents { type { repr } } } }` : '',
    ].join(' ')
    try {
      const response = await fetchImpl(policy.chain.graphql, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: `{ ${fields} }` }),
        signal: signal ?? AbortSignal.timeout(10_000),
      })
      const body = /** @type {any} */ (await response.json())
      if (!response.ok || body?.errors?.length) {
        return { ...found, chainError: body?.errors?.[0]?.message ?? `GraphQL HTTP ${response.status}` }
      }
      const effects = body?.data?.transaction?.effects
      const objectType = body?.data?.object?.asMoveObject?.contents?.type?.repr
      const txOk = effects?.status === 'SUCCESS'
      return {
        ...found,
        ...(objectType ? { objectType } : {}),
        ...(effects?.checkpoint?.sequenceNumber !== undefined ? { checkpoint: effects.checkpoint.sequenceNumber } : {}),
        ...(txOk || objectType ? { level: /** @type {const} */ ('L2') } : {}),
        ...(digest && effects && !txOk ? { chainError: `transaction status ${effects.status}` } : {}),
        ...(object && !objectType && !txOk ? { chainError: 'object not found on chain' } : {}),
      }
    } catch (error) {
      return { ...found, chainError: error instanceof Error ? error.message : String(error) }
    }
  }

  /** @param {Verdict} v @param {string} preparer @param {OnchainSpec} spec */
  function render(v, preparer, spec) {
    const seconds = (v.waitedMs / 1000).toFixed(1)
    const net = policy.chain.network
    /** @type {string[]} */
    const lines = []
    if (v.verdict === 'CONFIRMED') {
      lines.push(`[chain-sensor] CONFIRMED on ${net} (${v.level === 'L2' ? 'L2: the chain itself shows it' : 'L1: reported by the system; the chain was not read'}) — ${preparer} ${v.target} is ${v.status} after ${seconds}s.`)
      if (v.object) lines.push(`  object ${v.object}${v.objectType ? ` (${v.objectType})` : ''}`)
      if (v.object && policy.chain.explorerObject) lines.push(`  explorer: ${policy.chain.explorerObject.replace('{object}', v.object)}`)
      if (v.digest) lines.push(`  transaction ${v.digest}${v.checkpoint !== undefined ? ` · checkpoint ${v.checkpoint}` : ''}`)
      if (v.digest && policy.chain.explorer) lines.push(`  explorer: ${policy.chain.explorer.replace('{digest}', v.digest)}`)
      if (v.chainError) lines.push(`  chain check: ${v.chainError}`)
      lines.push('  Report it as done, with this evidence.')
    } else if (v.verdict === 'FAILED') {
      lines.push(`[chain-sensor] FAILED — ${preparer} ${v.target} reached ${v.status} after ${seconds}s. The system accepted the change but it did not reach the chain. Tell the user it failed; do not report it as done.`)
    } else if (v.verdict === 'NOT_CONFIRMED') {
      lines.push(`[chain-sensor] NOT CONFIRMED — ${preparer} ${v.target} is still ${v.status ?? 'unknown'} after ${seconds}s (limit ${spec.poll.timeoutMs / 1000}s). The system accepted the change but the chain has not confirmed it; the process that writes to the chain may be stopped or slow. Do NOT report it as done; tell the user it is pending and offer to check again.`)
    } else if (v.verdict === 'CANCELLED') {
      lines.push(`[chain-sensor] CANCELLED — stopped waiting for ${preparer} ${v.target} (last status ${v.status ?? 'unknown'}). Its on-chain state is unknown; do not report it as done.`)
    } else {
      lines.push(`[chain-sensor] UNKNOWN TARGET — the commit result has nothing at ${spec.targetPath}, so the change could not be followed on-chain. Do not report it as done without checking it.`)
    }
    const machine = { verdict: v.verdict, level: v.level, tool: preparer, target: v.target, status: v.status, waitedMs: v.waitedMs, object: v.object, digest: v.digest, checkpoint: v.checkpoint }
    lines.push(`  ${JSON.stringify(Object.fromEntries(Object.entries(machine).filter(([, value]) => value !== undefined)))}`)
    return lines.join('\n')
  }

  /**
   * Models copy fields from the commit result above the verdict, which shows the state before the
   * chain step. Say which values are current, so the answer does not contradict the verdict.
   * @param {Verdict} v @param {OnchainSpec} spec
   */
  function stale(v, spec) {
    if (v.status === undefined) return ''
    const field = spec.poll.statusPath.replace(/^\$\.?/, '') || 'status'
    return `\n  Note: the result above shows the state before the chain step. The latest ${field} is ${v.status} (read with ${spec.poll.tool} after ${(v.waitedMs / 1000).toFixed(1)}s); report that value, not the older one.`
  }

  return { postExecute, watch }
}

/** @param {Verdict['verdict']} verdict @param {string | undefined} target @returns {Verdict} */
function blankVerdict(verdict, target) {
  return { verdict, level: undefined, target, status: undefined, waitedMs: 0, object: undefined, objectType: undefined, digest: undefined, checkpoint: undefined, chainError: undefined }
}

/** @param {unknown} value */
function asString(value) {
  return typeof value === 'string' && value ? value : undefined
}

/** @param {number} ms @param {AbortSignal} [signal] */
function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(undefined)
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The policy comes from `config.policy` or DSH_CHAIN_POLICY when one is set (one policy for every
 * conversation); otherwise from the `chain-policy.yaml` (or `.dsh/chain-policy.yaml`) of each
 * conversation's workspace, so a person only puts the file next to AGENTS.md. A workspace without one
 * is left alone.
 * @param {any} ctx - Cordis context
 * @param {{ policy?: string }} [config]
 */
export function apply(ctx, config) {
  let sequence = 0
  const scope = scopedEngines(
    (policy) => {
      /** @type {CallTool} */
      const callTool = async ({ agent, tool, args, signal }) => {
        const call = { type: 'tool-call', id: `chain-sensor-${Date.now()}-${++sequence}`, name: `mcp__${policy.server}__${tool}`, arguments: JSON.stringify(args) }
        // No `log`: the sensor's own reads stay out of the session; only its verdict is recorded.
        const batch = await ctx.tools.execute({ calls: [call], signal: signal ?? AbortSignal.timeout(30_000), agent })
        return batch.results[0]?.result ?? { isError: true, content: [] }
      }
      return createSensor(policy, { callTool })
    },
    { path: config?.policy ?? process.env.DSH_CHAIN_POLICY },
  )
  ctx.on('tools/post-execute', (exec, result, next) => {
    const scoped = scope.forAgent(exec.agent)
    return scoped && 'engine' in scoped ? scoped.engine.postExecute(exec, result, next) : next()
  })
}
