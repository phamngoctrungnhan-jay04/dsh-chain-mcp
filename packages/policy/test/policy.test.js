import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { PolicyError, classify, fillTemplate, getPath, isMainnet, loadPolicy, parseDuration, parsePolicy, preparedFromMessages } from '../src/index.js'

const OCTAP = fileURLToPath(new URL('../../../examples/octap/chain-policy.yaml', import.meta.url))

const MINIMAL = `
server: demo
chain: { network: sui-testnet }
twoStep:
  commit: apply
  idArg: id
  prepared: { idPath: $.id, summaryPath: $.summary }
tools:
  read_thing: { class: read }
  change_thing: { class: prepare, onchain: thing }
  apply: { class: commit }
onchain:
  thing:
    targetPath: $.thing.id
    poll: { tool: read_thing, args: { id: '{target}' }, statusPath: $.status, done: [LIVE] }
`

describe('parsePolicy', () => {
  it('reads the OctaP example', async () => {
    const policy = await loadPolicy(OCTAP)
    assert.equal(policy.server, 'octap')
    assert.equal(policy.twoStep?.commit, 'confirm_change')
    assert.equal(policy.tools.revoke_api_key.class, 'forbidden')
    assert.equal(policy.tools.activate_voucher.onchain, 'voucher-publish')
    assert.deepEqual(policy.onchain['voucher-publish'].poll.done, ['PUBLISHED'])
    assert.equal(policy.onchain['voucher-publish'].poll.everyMs, 3000)
    assert.equal(policy.onchain['voucher-publish'].poll.timeoutMs, 45_000)
    assert.deepEqual(policy.tools.find_member.redact, ['email', 'phone'])
    assert.equal(isMainnet(policy), false)
  })

  it('applies defaults', () => {
    const policy = parsePolicy(MINIMAL)
    assert.equal(policy.limits.maxCommitsPerTurn, 3)
    assert.equal(policy.chain.allowMainnetWrites, false)
    assert.deepEqual(policy.onchain.thing.poll.failed, [])
    assert.equal(policy.onchain.thing.poll.timeoutMs, 45_000)
  })

  it('reports every problem at once', () => {
    const bad = `
server: 'bad name!'
tools:
  a: { class: write }
  b: { class: prepare, onchain: missing }
  c: { class: read, redact: [ssn] }
`
    assert.throws(
      () => parsePolicy(bad, 'bad.yaml'),
      (error) => {
        assert.ok(error instanceof PolicyError)
        const text = error.problems.join('\n')
        for (const expected of ['`server`', 'chain.network', 'tools.a.class', 'tools.b.onchain names "missing"', 'tools.c.redact']) {
          assert.ok(text.includes(expected), `missing problem about ${expected}\n${text}`)
        }
        assert.ok(error.message.startsWith('bad.yaml is invalid'))
        return true
      },
    )
  })

  it('requires twoStep when a commit tool exists, and a read tool to poll', () => {
    const noTwoStep = MINIMAL.replace(/twoStep:[\s\S]*?summaryPath: \$\.summary \}\n/, '')
    assert.throws(() => parsePolicy(noTwoStep), /needs a `twoStep` section/)
    const pollsAWrite = MINIMAL.replace('tool: read_thing', 'tool: change_thing')
    assert.throws(() => parsePolicy(pollsAWrite), /poll.tool must name a `read` tool/)
  })

  it('rejects YAML that is not a mapping', () => {
    assert.throws(() => parsePolicy('- just\n- a list\n'), /must be a mapping/)
    assert.throws(() => parsePolicy('server: [unclosed'), /not valid YAML/)
  })

  it('treats a mainnet network as mainnet', () => {
    assert.equal(isMainnet(parsePolicy(MINIMAL.replace('sui-testnet', 'sui-mainnet'))), true)
  })
})

describe('classify', () => {
  const policy = parsePolicy(MINIMAL)
  it('names tools of the policy server', () => {
    assert.deepEqual(classify(policy, 'mcp__demo__apply'), { managed: true, raw: 'apply', rule: policy.tools.apply })
  })
  it('returns no rule for an unlisted tool of the server', () => {
    assert.deepEqual(classify(policy, 'mcp__demo__drop_everything'), { managed: true, raw: 'drop_everything', rule: undefined })
  })
  it('leaves other servers and built-in tools alone', () => {
    assert.deepEqual(classify(policy, 'mcp__other__apply'), { managed: false })
    assert.deepEqual(classify(policy, 'bash'), { managed: false })
  })
  it('does not treat inherited object keys as tools', () => {
    assert.equal(classify(policy, 'mcp__demo__toString').rule, undefined)
  })
})

describe('helpers', () => {
  it('getPath reads keys, indexes and quoted keys', () => {
    const value = { voucher: { voucherId: 'v1', list: [{ a: 1 }], 'odd-key': 2 } }
    assert.equal(getPath(value, '$.voucher.voucherId'), 'v1')
    assert.equal(getPath(value, '$.voucher.list[0].a'), 1)
    assert.equal(getPath(value, "$.voucher['odd-key']"), 2)
    assert.equal(getPath(value, '$.missing.deep'), undefined)
    assert.equal(getPath(value, '$'), value)
    assert.throws(() => getPath(value, 'voucher'), /start with \$/)
    assert.throws(() => getPath(value, '$..voucher'), /unsupported path/)
  })

  it('fillTemplate replaces known placeholders only', () => {
    assert.deepEqual(fillTemplate({ id: '{target}', keep: '{other}', n: 1, list: ['{target}'] }, { target: 'v9' }), {
      id: 'v9',
      keep: '{other}',
      n: 1,
      list: ['v9'],
    })
  })

  it('parseDuration accepts ms, s, m and numbers', () => {
    assert.equal(parseDuration('500ms'), 500)
    assert.equal(parseDuration('3s'), 3000)
    assert.equal(parseDuration('2m'), 120_000)
    assert.equal(parseDuration(250), 250)
    assert.equal(parseDuration('soon'), undefined)
    assert.equal(parseDuration(-1), undefined)
  })
})

describe('preparedFromMessages', () => {
  const policy = parsePolicy(MINIMAL)
  const call = (id, name, args) => ({ role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] })
  const result = (callId, json, extra = {}) => ({ role: 'tool', source: { kind: 'tool', callId }, content: [{ type: 'text', text: JSON.stringify(json) }, { type: 'text', text: '[chain-sensor] …' }], ...extra })

  it('rebuilds prepared changes and marks committed ones', () => {
    const messages = [
      call('t1', 'mcp__demo__change_thing', { thing: 'a' }),
      result('t1', { id: 'p1', summary: 'Change thing a', expiresAt: '2026-12-04T05:00:00Z' }),
      call('t2', 'mcp__demo__change_thing', { thing: 'b' }),
      result('t2', { id: 'p2', summary: 'Change thing b' }),
      call('t3', 'mcp__demo__apply', { id: 'p1' }),
      result('t3', { done: true }),
    ]
    const prepared = preparedFromMessages(policy, messages)
    assert.deepEqual([...prepared.keys()], ['p1', 'p2'])
    assert.deepEqual(prepared.get('p1'), { tool: 'change_thing', args: { thing: 'a' }, summary: 'Change thing a', expiresAt: undefined, committed: true }) // MINIMAL declares no expiresPath
    assert.equal(prepared.get('p2').committed, false)
  })

  it('ignores failed results, other servers and missing histories', () => {
    const messages = [
      call('t1', 'mcp__demo__change_thing', {}),
      result('t1', { id: 'p1', summary: 's' }, { isError: true }),
      call('t2', 'mcp__other__change_thing', {}),
      result('t2', { id: 'p2', summary: 's' }),
      call('t3', 'mcp__demo__change_thing', {}),
      { role: 'tool', source: { callId: 't3' }, content: [{ type: 'text', text: 'Error: denied' }] },
    ]
    assert.equal(preparedFromMessages(policy, messages).size, 0)
    assert.equal(preparedFromMessages(policy, undefined).size, 0)
  })
})

describe('workspace policy resolution', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, utimesSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createPolicyResolver, scopedEngines } = await import('../src/index.js')
  const workspace = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'chain-policy-'))
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true })
      writeFileSync(join(dir, name), text)
    }
    return { session: { header: { cwd: dir } }, dir }
  }

  it('finds chain-policy.yaml, then .dsh/chain-policy.yaml, in the conversation workspace', () => {
    const resolver = createPolicyResolver()
    assert.equal(resolver.resolve(workspace({ 'chain-policy.yaml': MINIMAL })).policy.server, 'demo')
    assert.equal(resolver.resolve(workspace({ '.dsh/chain-policy.yaml': MINIMAL })).policy.server, 'demo')
  })

  it('reports no policy for a workspace without one, or without a cwd', () => {
    const resolver = createPolicyResolver()
    assert.equal(resolver.resolve(workspace({})).none, true)
    assert.equal(resolver.resolve(undefined).none, true)
  })

  it('reports an invalid policy as an error, not as none', () => {
    const resolved = createPolicyResolver().resolve(workspace({ 'chain-policy.yaml': 'server: [' }))
    assert.match(resolved.error, /not valid YAML/)
  })

  it('re-reads the file when it changes', () => {
    const agent = workspace({ 'chain-policy.yaml': MINIMAL })
    const resolver = createPolicyResolver()
    assert.equal(resolver.resolve(agent).policy.server, 'demo')
    const file = join(agent.dir, 'chain-policy.yaml')
    writeFileSync(file, MINIMAL.replace('server: demo', 'server: other'))
    utimesSync(file, new Date(), new Date(Date.now() + 5000))
    assert.equal(resolver.resolve(agent).policy.server, 'other')
  })

  it('uses a fixed path for every conversation when one is given', () => {
    const { dir } = workspace({ 'p.yaml': MINIMAL })
    const resolver = createPolicyResolver({ path: join(dir, 'p.yaml') })
    assert.equal(resolver.resolve(undefined).policy.server, 'demo')
    assert.match(createPolicyResolver({ path: join(dir, 'missing.yaml') }).resolve().error, /not found/)
  })

  it('keeps one engine per policy and replaces it when the policy changes', () => {
    let created = 0
    const scope = scopedEngines((policy) => ({ id: ++created, server: policy.server }))
    const agent = workspace({ 'chain-policy.yaml': MINIMAL })
    assert.equal(scope.forAgent(agent).engine.id, 1)
    assert.equal(scope.forAgent(agent).engine.id, 1)
    assert.equal(scope.forAgent(workspace({})), undefined)
  })
})
