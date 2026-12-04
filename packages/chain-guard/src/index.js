// @ts-check
/**
 * dsh-chain-guard: puts one MCP server of a blockchain-backed system behind its chain-policy.yaml.
 *
 * - G1 a tool of that server the policy does not list is denied (fail-closed);
 * - G2 a `forbidden` tool is denied, with the policy's reason;
 * - G3 every successful `prepare` result is frozen: its id, tool, arguments, summary, expiry, digest;
 * - G4 a `commit` that names an id no prepare in this agent returned, an id already committed, or
 *   an expired one is denied before anyone is asked;
 * - G5 a valid `commit` asks a person, showing the frozen summary (not the model's retelling);
 * - G6 on a mainnet network, prepares and commits are denied unless the policy allows mainnet writes;
 * - G7 more commits in one turn than the policy allows are denied.
 *
 * G1, G2, G4, G6 and G7 are also registered with `ctx.tools.guard`, DSH's monotonic final check that
 * runs after approval and that no other listener can turn back into an allow. The pre-execute listener
 * repeats them so a bad call is refused before a person is asked about it.
 */
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { classify, getPath, isMainnet, preparedFromMessages, resultJson, scopedEngines } from '../../policy/src/index.js'

export const name = 'dsh-chain-guard'
export const inject = ['tools']

/** @typedef {import('@dsh-chain-mcp/policy').Policy} Policy */
/** @typedef {{ name: string, code: string, reason?: string }} ToolErrorInfo */
/** @typedef {{ name: string, arguments: unknown, agent?: object }} Exec */
/** @typedef {{ kind: 'allow' } | { kind: 'deny', reason: string, info?: ToolErrorInfo } | { kind: 'cancel' } | { kind: 'ask', reason?: string, displayReason?: { en: string, [locale: string]: string } }} PreDecision */

/**
 * @typedef {object} Prepared
 * @property {string} tool - raw tool name that prepared the change
 * @property {unknown} args
 * @property {string} summary
 * @property {number | undefined} expiresAt - epoch ms
 * @property {string} digest - sha256 of tool, arguments and summary
 * @property {boolean} committed
 */

/** @typedef {{ prepared: Map<string, Prepared>, turn: number | undefined, commits: number }} AgentState */

const ERROR_NAME = 'ChainGuardError'

/**
 * @param {Policy} policy
 * @param {{ now?: () => number }} [options]
 */
export function createGuard(policy, options = {}) {
  const now = options.now ?? (() => Date.now())
  // Model-facing messages name the policy file, not where it lives on this machine.
  const policyName = basename(policy.source)
  /** @type {WeakMap<object, AgentState>} */
  const states = new WeakMap()
  /** @type {AgentState} */
  const detached = { prepared: new Map(), turn: undefined, commits: 0 }

  /** @param {object | undefined} agent @returns {AgentState} */
  function stateOf(agent) {
    if (!agent) return detached
    let state = states.get(agent)
    if (!state) {
      state = { prepared: new Map(), turn: undefined, commits: 0 }
      states.set(agent, state)
    }
    return state
  }

  /**
   * The denial for a call, from the checks that do not need a person: G1, G2, G4, G6, G7.
   * @param {Exec} exec
   * @returns {{ reason: string, info: ToolErrorInfo } | undefined}
   */
  function refusal(exec) {
    const seen = classify(policy, exec.name)
    if (!seen.managed) return undefined
    const { raw, rule } = seen
    if (!rule) {
      return deny('UNKNOWN_TOOL', `${raw} is not listed in ${policyName}, so this harness does not run it. Use a listed tool, or ask the user to add this one to the policy.`)
    }
    if (rule.class === 'forbidden') {
      return deny('FORBIDDEN_TOOL', `${raw} is forbidden by ${policyName}${rule.reason ? `: ${rule.reason}` : '.'} Tell the user; do not try another way to do it.`)
    }
    if ((rule.class === 'prepare' || rule.class === 'commit') && isMainnet(policy) && !policy.chain.allowMainnetWrites) {
      return deny('MAINNET_WRITE', `${policy.chain.network} is a mainnet network and ${policyName} does not allow writes there.`)
    }
    if (rule.class !== 'commit' || !policy.twoStep) return undefined

    const state = stateOf(exec.agent)
    const id = commitId(exec)
    if (!id) return deny('MISSING_ID', `${raw} needs the ${policy.twoStep.idArg} that a prepare tool returned.`)
    const prepared = state.prepared.get(id) ?? restore(exec.agent, state).get(id)
    if (!prepared) {
      return deny('UNKNOWN_ID', `No prepare step in this session returned ${policy.twoStep.idArg} "${id}". Prepare the change again and show the user its summary before committing.`)
    }
    if (prepared.committed) {
      return deny('ALREADY_COMMITTED', `The change "${prepared.summary}" was already committed once with this ${policy.twoStep.idArg}. Do not commit it again.`)
    }
    if (prepared.expiresAt !== undefined && now() >= prepared.expiresAt) {
      return deny('EXPIRED_ID', `The prepared change "${prepared.summary}" expired. Prepare it again and show the user the new summary.`)
    }
    if (state.commits >= policy.limits.maxCommitsPerTurn) {
      return deny('TOO_MANY_COMMITS', `This turn already committed ${state.commits} change(s), the most ${policyName} allows. Stop and let the user review before more changes.`)
    }
    return undefined
  }

  /**
   * After a restart the in-memory record is empty, but DSH rebuilds the conversation from the session
   * log. Re-freeze the prepared changes from the messages the model saw; ids already known keep
   * their record. An id that was never prepared in this conversation stays unknown.
   * @param {any} agent @param {AgentState} state
   * @returns {Map<string, Prepared>}
   */
  function restore(agent, state) {
    const messages = typeof agent?.session?.deriveMessages === 'function' ? agent.session.deriveMessages() : undefined
    for (const [id, change] of preparedFromMessages(policy, messages)) {
      if (!state.prepared.has(id)) state.prepared.set(id, { ...change, digest: digestOf(change.tool, change.args, change.summary) })
    }
    return state.prepared
  }

  /** @param {Exec} exec */
  function commitId(exec) {
    const args = /** @type {Record<string, unknown> | null} */ (typeof exec.arguments === 'object' ? exec.arguments : null)
    const id = args && policy.twoStep ? args[policy.twoStep.idArg] : undefined
    return typeof id === 'string' && id ? id : undefined
  }

  /**
   * `tools/pre-execute`: refuse what the checks refuse, then ask a person for every valid commit.
   * @param {Exec} exec
   * @param {() => Promise<PreDecision>} next
   * @returns {Promise<PreDecision>}
   */
  async function preExecute(exec, next) {
    const refused = refusal(exec)
    if (refused) return { kind: 'deny', ...refused }
    const seen = classify(policy, exec.name)
    const inner = await next()
    if (!seen.managed || seen.rule?.class !== 'commit' || inner.kind === 'deny' || inner.kind === 'cancel') return inner
    const id = /** @type {string} */ (commitId(exec))
    const prepared = /** @type {Prepared} */ (stateOf(exec.agent).prepared.get(id))
    const short = prepared.digest.slice(0, 12)
    return {
      kind: 'ask',
      reason: `chain-guard: commit ${prepared.tool} ${id} digest ${short}`,
      displayReason: {
        en: `Apply this change? ${prepared.summary} — prepared by ${prepared.tool}, digest ${short}`,
        vi: `Thực hiện thay đổi này? ${prepared.summary} — chuẩn bị bởi ${prepared.tool}, digest ${short}`,
      },
    }
  }

  /**
   * `ctx.tools.guard`: the same checks as a final, monotonic denial. A commit that passes is recorded
   * here, right before it runs, so a second commit of the same id is refused.
   * @param {Exec} exec
   * @returns {{ reason: string, info: ToolErrorInfo } | undefined}
   */
  function guard(exec) {
    const refused = refusal(exec)
    if (refused) return refused
    const seen = classify(policy, exec.name)
    if (seen.managed && seen.rule?.class === 'commit' && policy.twoStep) {
      const state = stateOf(exec.agent)
      const prepared = state.prepared.get(/** @type {string} */ (commitId(exec)))
      if (prepared) prepared.committed = true
      state.commits += 1
    }
    return undefined
  }

  /**
   * `tools/post-execute`: freeze each successful prepare result. Never changes the result.
   * @template D
   * @param {Exec} exec
   * @param {{ isError?: boolean, value?: unknown, content?: Array<{ type?: string, text?: string }> }} result
   * @param {() => Promise<D>} next
   * @returns {Promise<D>}
   */
  async function postExecute(exec, result, next) {
    const decision = await next()
    const seen = classify(policy, exec.name)
    if (!seen.managed || seen.rule?.class !== 'prepare' || !policy.twoStep || result.isError) return decision
    const json = resultJson(result)
    const id = getPath(json, policy.twoStep.prepared.idPath)
    const summary = getPath(json, policy.twoStep.prepared.summaryPath)
    if (typeof id !== 'string' || !id) return decision
    const expires = policy.twoStep.prepared.expiresPath ? getPath(json, policy.twoStep.prepared.expiresPath) : undefined
    const expiresAt = typeof expires === 'string' || typeof expires === 'number' ? new Date(expires).getTime() : undefined
    const text = typeof summary === 'string' && summary ? summary : `${seen.raw} ${JSON.stringify(exec.arguments)}`
    stateOf(exec.agent).prepared.set(id, {
      tool: seen.raw,
      args: exec.arguments,
      summary: text,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
      digest: digestOf(seen.raw, exec.arguments, text),
      committed: false,
    })
    return decision
  }

  /**
   * `agent/pre-step`: a new turn resets the per-turn commit count.
   * @template D
   * @param {{ agent?: object, turn: number }} payload
   * @param {() => Promise<D>} next
   */
  function preStep(payload, next) {
    const state = stateOf(payload.agent)
    if (state.turn !== payload.turn) {
      state.turn = payload.turn
      state.commits = 0
    }
    return next()
  }

  return { preExecute, guard, postExecute, preStep, refusal }
}

/** The digest shown on the approval card: what was prepared, by which tool, with which arguments. */
function digestOf(tool, args, summary) {
  return createHash('sha256').update(JSON.stringify([tool, args, summary])).digest('hex')
}

/** @param {string} code @param {string} reason @returns {{ reason: string, info: ToolErrorInfo }} */
function deny(code, reason) {
  return { reason: `chain-guard: ${reason}`, info: { name: ERROR_NAME, code: `CHAIN_GUARD_${code}` } }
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
  const scope = scopedEngines((policy) => createGuard(policy), { path: config?.policy ?? process.env.DSH_CHAIN_POLICY })
  // A policy file that exists but does not parse blocks every MCP tool (fail-closed) and says why.
  /** @param {{ name: string }} exec @param {string} error */
  const blocked = (exec, error) =>
    exec.name.startsWith('mcp__')
      ? { reason: `chain-guard: the chain-policy.yaml of this workspace is invalid, so MCP tools are blocked until it is fixed. ${error.slice(0, 400)}`, info: { name: ERROR_NAME, code: 'CHAIN_GUARD_INVALID_POLICY' } }
      : undefined
  ctx.on('tools/pre-execute', (exec, next) => {
    const scoped = scope.forAgent(exec.agent)
    if (!scoped) return next()
    if ('error' in scoped) {
      const denial = blocked(exec, scoped.error)
      return denial ? Promise.resolve({ kind: 'deny', ...denial }) : next()
    }
    return scoped.engine.preExecute(exec, next)
  })
  ctx.on('tools/post-execute', (exec, result, next) => {
    const scoped = scope.forAgent(exec.agent)
    return scoped && 'engine' in scoped ? scoped.engine.postExecute(exec, result, next) : next()
  })
  ctx.on('agent/pre-step', (payload, next) => {
    const scoped = scope.forAgent(payload.agent)
    return scoped && 'engine' in scoped ? scoped.engine.preStep(payload, next) : next()
  })
  ctx.tools.guard((exec) => {
    const scoped = scope.forAgent(exec.agent)
    if (!scoped) return undefined
    return 'error' in scoped ? blocked(exec, scoped.error) : scoped.engine.guard(exec)
  })
}
