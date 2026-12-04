import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, it } from 'node:test'
import { loadPolicySync, parsePolicy } from '@dsh-chain-mcp/policy'
import { createGuard } from '../src/index.js'

const OCTAP = loadPolicySync(fileURLToPath(new URL('../../../examples/octap/chain-policy.yaml', import.meta.url)))
const allow = async () => ({ kind: 'allow' })
const accept = async () => ({ kind: 'accept' })

/** A successful MCP result the way dsh-mcp-client hands it to post-execute. */
function mcpResult(json, { structured = true } = {}) {
  const text = JSON.stringify(json)
  return {
    isError: false,
    value: { content: [{ type: 'text', text }], ...(structured ? { structuredContent: json } : {}) },
    content: [{ type: 'text', text }],
  }
}

describe('chain-guard on the OctaP policy', () => {
  let clock
  let guard
  const agent = {}
  const call = (name, args = {}) => ({ name: `mcp__octap__${name}`, arguments: args, agent })

  /** Run a prepare tool through post-execute so the guard freezes it. */
  async function prepare(id, { tool = 'create_voucher', summary = 'Create a draft voucher code: PROBE', expiresInMs = 300_000, structured = true } = {}) {
    const result = mcpResult({ confirmationId: id, summary, expiresAt: new Date(clock + expiresInMs).toISOString() }, { structured })
    await guard.postExecute(call(tool, { code: 'PROBE' }), result, accept)
  }

  beforeEach(async () => {
    clock = Date.parse('2026-12-04T05:00:00Z')
    guard = createGuard(OCTAP, { now: () => clock })
    await guard.preStep({ agent, turn: 1 }, accept)
  })

  it('lets reads and prepares through without asking', async () => {
    assert.deepEqual(await guard.preExecute(call('list_vouchers'), allow), { kind: 'allow' })
    assert.deepEqual(await guard.preExecute(call('create_voucher', { code: 'X' }), allow), { kind: 'allow' })
    assert.equal(guard.guard(call('get_voucher', { voucherId: 'v1' })), undefined)
  })

  it('ignores tools of other servers and built-in tools', async () => {
    assert.deepEqual(await guard.preExecute({ name: 'bash', arguments: { command: 'ls' }, agent }, allow), { kind: 'allow' })
    assert.equal(guard.guard({ name: 'mcp__github__delete_repo', arguments: {}, agent }), undefined)
  })

  it('G1 denies a tool the policy does not list, in both checks', async () => {
    const decision = await guard.preExecute(call('drop_program'), allow)
    assert.equal(decision.kind, 'deny')
    assert.equal(decision.info.code, 'CHAIN_GUARD_UNKNOWN_TOOL')
    assert.match(decision.reason, /not listed in .*chain-policy.yaml/)
    assert.equal(guard.guard(call('drop_program')).info.code, 'CHAIN_GUARD_UNKNOWN_TOOL')
  })

  it('G2 denies a forbidden tool with the policy reason', async () => {
    const decision = await guard.preExecute(call('revoke_api_key', { keyPrefix: 'octap_live_1' }), allow)
    assert.equal(decision.info.code, 'CHAIN_GUARD_FORBIDDEN_TOOL')
    assert.match(decision.reason, /revoked by a person in the OctaP console/)
    assert.equal(guard.guard(call('revoke_api_key')).info.code, 'CHAIN_GUARD_FORBIDDEN_TOOL')
  })

  it('G3 + G5 asks a person with the frozen summary for a prepared change', async () => {
    await prepare('c1', { summary: 'Activate voucher "Probe test" (PROBE-TEST2)' })
    const decision = await guard.preExecute(call('confirm_change', { confirmationId: 'c1' }), allow)
    assert.equal(decision.kind, 'ask')
    assert.match(decision.displayReason.en, /^Apply this change\? Activate voucher "Probe test" \(PROBE-TEST2\) — prepared by create_voucher, digest [0-9a-f]{12}$/)
    assert.match(decision.displayReason.vi, /^Thực hiện thay đổi này\?/)
    assert.match(decision.reason, /^chain-guard: commit create_voucher c1 digest/)
  })

  it('G3 also reads a prepare result that has no structuredContent', async () => {
    await prepare('c2', { structured: false })
    assert.equal((await guard.preExecute(call('confirm_change', { confirmationId: 'c2' }), allow)).kind, 'ask')
  })

  it('G3 ignores failed prepares', async () => {
    await guard.postExecute(call('create_voucher'), { isError: true, content: [{ type: 'text', text: '{"confirmationId":"c3"}' }] }, accept)
    assert.equal((await guard.preExecute(call('confirm_change', { confirmationId: 'c3' }), allow)).info.code, 'CHAIN_GUARD_UNKNOWN_ID')
  })

  it('G4 denies an id no prepare returned, without asking', async () => {
    const decision = await guard.preExecute(call('confirm_change', { confirmationId: 'made-up' }), allow)
    assert.equal(decision.kind, 'deny')
    assert.equal(decision.info.code, 'CHAIN_GUARD_UNKNOWN_ID')
    assert.equal((await guard.preExecute(call('confirm_change', {}), allow)).info.code, 'CHAIN_GUARD_MISSING_ID')
  })

  it('G4 denies a second commit of the same id', async () => {
    await prepare('c4')
    assert.equal((await guard.preExecute(call('confirm_change', { confirmationId: 'c4' }), allow)).kind, 'ask')
    assert.equal(guard.guard(call('confirm_change', { confirmationId: 'c4' })), undefined) // approved, runs
    const again = await guard.preExecute(call('confirm_change', { confirmationId: 'c4' }), allow)
    assert.equal(again.info.code, 'CHAIN_GUARD_ALREADY_COMMITTED')
    assert.equal(guard.guard(call('confirm_change', { confirmationId: 'c4' })).info.code, 'CHAIN_GUARD_ALREADY_COMMITTED')
  })

  it('G4 denies an expired id, also when it expires while the person decides', async () => {
    await prepare('c5', { expiresInMs: 60_000 })
    assert.equal((await guard.preExecute(call('confirm_change', { confirmationId: 'c5' }), allow)).kind, 'ask')
    clock += 61_000 // the person took longer than the prepared change lives
    assert.equal(guard.guard(call('confirm_change', { confirmationId: 'c5' })).info.code, 'CHAIN_GUARD_EXPIRED_ID')
  })

  it('G4 keeps prepared changes per agent', async () => {
    await prepare('c6')
    const other = { name: 'mcp__octap__confirm_change', arguments: { confirmationId: 'c6' }, agent: {} }
    assert.equal((await guard.preExecute(other, allow)).info.code, 'CHAIN_GUARD_UNKNOWN_ID')
  })

  it('G5 keeps an inner deny or cancel instead of asking', async () => {
    await prepare('c7')
    const inner = async () => ({ kind: 'deny', reason: 'plan mode' })
    assert.deepEqual(await guard.preExecute(call('confirm_change', { confirmationId: 'c7' }), inner), { kind: 'deny', reason: 'plan mode' })
  })

  it('G7 limits commits per turn and resets on the next turn', async () => {
    for (const id of ['a', 'b', 'c', 'd']) await prepare(id)
    for (const id of ['a', 'b', 'c']) assert.equal(guard.guard(call('confirm_change', { confirmationId: id })), undefined)
    assert.equal((await guard.preExecute(call('confirm_change', { confirmationId: 'd' }), allow)).info.code, 'CHAIN_GUARD_TOO_MANY_COMMITS')
    await guard.preStep({ agent, turn: 2 }, accept)
    assert.equal((await guard.preExecute(call('confirm_change', { confirmationId: 'd' }), allow)).kind, 'ask')
  })

  it('after a restart, restores prepared changes from the conversation DSH rebuilt', async () => {
    const restarted = createGuard(OCTAP, { now: () => clock })
    const history = [
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'mcp__octap__activate_voucher', arguments: '{"voucherId":"v1"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 't1' }, content: [{ type: 'text', text: JSON.stringify({ confirmationId: 'r1', summary: 'Activate voucher "R"', expiresAt: new Date(clock + 300_000).toISOString() }) }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't2', name: 'mcp__octap__create_voucher', arguments: '{}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 't2' }, content: [{ type: 'text', text: JSON.stringify({ confirmationId: 'r2', summary: 'Create' }) }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't3', name: 'mcp__octap__confirm_change', arguments: '{"confirmationId":"r2"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 't3' }, content: [{ type: 'text', text: '{"done":true}' }] },
    ]
    const resumed = { session: { deriveMessages: () => history } }
    const commit = (id) => ({ name: 'mcp__octap__confirm_change', arguments: { confirmationId: id }, agent: resumed })
    const decision = await restarted.preExecute(commit('r1'), allow)
    assert.equal(decision.kind, 'ask')
    assert.match(decision.displayReason.en, /Activate voucher "R" — prepared by activate_voucher/)
    assert.equal((await restarted.preExecute(commit('r2'), allow)).info.code, 'CHAIN_GUARD_ALREADY_COMMITTED')
    assert.equal((await restarted.preExecute(commit('never-prepared'), allow)).info.code, 'CHAIN_GUARD_UNKNOWN_ID')
  })

  it('post-execute never changes the decision', async () => {
    const decision = { kind: 'accept', content: [{ type: 'text', text: 'x' }] }
    assert.equal(await guard.postExecute(call('create_voucher'), mcpResult({ confirmationId: 'z', summary: 's' }), async () => decision), decision)
  })
})

describe('chain-guard on a mainnet policy', () => {
  const policy = parsePolicy(`
server: wallet
chain: { network: sui-mainnet }
twoStep: { commit: send, idArg: id, prepared: { idPath: $.id, summaryPath: $.summary } }
tools:
  balance: { class: read }
  build_transfer: { class: prepare }
  send: { class: commit }
`)
  const guard = createGuard(policy)
  const call = (name) => ({ name: `mcp__wallet__${name}`, arguments: { id: 'x' }, agent: {} })

  it('G6 denies prepares and commits but not reads', async () => {
    assert.equal((await guard.preExecute(call('build_transfer'), allow)).info.code, 'CHAIN_GUARD_MAINNET_WRITE')
    assert.equal(guard.guard(call('send')).info.code, 'CHAIN_GUARD_MAINNET_WRITE')
    assert.deepEqual(await guard.preExecute(call('balance'), allow), { kind: 'allow' })
  })

  it('allows mainnet writes when the policy says so', async () => {
    const open = createGuard({ ...policy, chain: { ...policy.chain, allowMainnetWrites: true } })
    assert.deepEqual(await open.preExecute(call('build_transfer'), allow), { kind: 'allow' })
  })
})

describe('chain-guard apply (workspace policy)', async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { apply } = await import('../src/index.js')
  const octapText = readFileSync(fileURLToPath(new URL('../../../examples/octap/chain-policy.yaml', import.meta.url)), 'utf8')
  const fakeCtx = () => {
    const handlers = {}
    const guards = []
    return { handlers, guards, on: (event, fn) => (handlers[event] = fn), tools: { guard: (fn) => guards.push(fn) } }
  }
  const agentIn = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-ws-'))
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
    return { session: { header: { cwd: dir } } }
  }
  const saved = process.env.DSH_CHAIN_POLICY
  delete process.env.DSH_CHAIN_POLICY

  it('applies the workspace policy without any configuration', async () => {
    const ctx = fakeCtx()
    apply(ctx, {})
    const agent = agentIn({ 'chain-policy.yaml': octapText })
    const decision = await ctx.handlers['tools/pre-execute']({ name: 'mcp__octap__revoke_api_key', arguments: {}, agent }, allow)
    assert.equal(decision.info.code, 'CHAIN_GUARD_FORBIDDEN_TOOL')
    assert.equal(ctx.guards[0]({ name: 'mcp__octap__revoke_api_key', arguments: {}, agent }).info.code, 'CHAIN_GUARD_FORBIDDEN_TOOL')
  })

  it('leaves a workspace without a policy alone', async () => {
    const ctx = fakeCtx()
    apply(ctx, {})
    const agent = agentIn({})
    assert.deepEqual(await ctx.handlers['tools/pre-execute']({ name: 'mcp__octap__revoke_api_key', arguments: {}, agent }, allow), { kind: 'allow' })
    assert.equal(ctx.guards[0]({ name: 'mcp__octap__revoke_api_key', arguments: {}, agent }), undefined)
  })

  it('blocks every MCP tool, and only MCP tools, when the policy file is invalid', async () => {
    const ctx = fakeCtx()
    apply(ctx, {})
    const agent = agentIn({ 'chain-policy.yaml': 'server: [' })
    const decision = await ctx.handlers['tools/pre-execute']({ name: 'mcp__anything__list', arguments: {}, agent }, allow)
    assert.equal(decision.info.code, 'CHAIN_GUARD_INVALID_POLICY')
    assert.match(decision.reason, /invalid, so MCP tools are blocked/)
    assert.deepEqual(await ctx.handlers['tools/pre-execute']({ name: 'bash', arguments: {}, agent }, allow), { kind: 'allow' })
  })

  it('restores DSH_CHAIN_POLICY', () => {
    if (saved !== undefined) process.env.DSH_CHAIN_POLICY = saved
    assert.ok(true)
  })
})
