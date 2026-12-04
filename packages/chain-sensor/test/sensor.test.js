import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { loadPolicySync } from '@dsh-chain-mcp/policy'
import { createSensor } from '../src/index.js'

const OCTAP = loadPolicySync(fileURLToPath(new URL('../../../examples/octap/chain-policy.yaml', import.meta.url)))
const accept = async () => ({ kind: 'accept' })
/** A system that, unlike OctaP today, also returns the publish transaction digest. */
const WITH_DIGEST = {
  ...OCTAP,
  onchain: {
    'voucher-publish': { ...OCTAP.onchain['voucher-publish'], proof: { objectPath: '$.suiTermsId', digestPath: '$.publishDigest' } },
  },
}

function mcp(json) {
  const text = JSON.stringify(json)
  return { isError: false, value: { content: [{ type: 'text', text }], structuredContent: json }, content: [{ type: 'text', text }] }
}

/**
 * A sensor whose read tool returns `statuses` in turn (the last one repeats), on a fake clock.
 * @param {{ statuses: Array<string | Record<string, unknown>>, graphql?: (query: string) => { status?: number, body: unknown } | Error }} script
 */
function harness({ statuses, graphql, policy = OCTAP }) {
  let clock = 0
  const reads = []
  const queries = []
  const callTool = async ({ tool, args }) => {
    reads.push({ tool, args })
    const next = statuses[Math.min(reads.length - 1, statuses.length - 1)]
    const voucher = typeof next === 'string' ? { voucherId: args.voucherId, publishStatus: next } : { voucherId: args.voucherId, ...next }
    return mcp(voucher)
  }
  const fetch = async (_url, init) => {
    const { query } = JSON.parse(init.body)
    queries.push(query)
    const answer = graphql ? graphql(query) : { body: { data: {} } }
    if (answer instanceof Error) throw answer
    return { ok: (answer.status ?? 200) < 400, status: answer.status ?? 200, json: async () => answer.body }
  }
  const sensor = createSensor(policy, { callTool, fetch, now: () => clock, sleep: async (ms) => void (clock += ms) })
  return { sensor, reads, queries }
}

const agent = {}
const call = (name, args, extra = {}) => ({ name: `mcp__octap__${name}`, arguments: args, agent, ...extra })

/** Prepare with `tool`, then commit; returns the text the sensor appended (or undefined). */
async function prepareAndCommit(sensor, { tool = 'activate_voucher', commitResult = { done: true, voucher: { voucherId: 'v1', publishStatus: 'PUBLISHING' } }, extra = {} } = {}) {
  await sensor.postExecute(call(tool, { voucherId: 'v1' }), mcp({ confirmationId: 'c1', summary: 'Activate voucher' }), accept)
  const decision = await sensor.postExecute(call('confirm_change', { confirmationId: 'c1' }, extra), mcp(commitResult), accept)
  return decision.content?.at(-1)?.text
}

describe('chain-sensor on the OctaP policy', () => {
  it('waits until PUBLISHED and reports L1 when the system exposes no chain ids', async () => {
    const { sensor, reads, queries } = harness({ statuses: ['PUBLISHING', 'PUBLISHING', 'PUBLISHED'] })
    const text = await prepareAndCommit(sensor)
    assert.match(text, /^\[chain-sensor\] CONFIRMED on sui-testnet \(L1: reported by the system; the chain was not read\) — activate_voucher v1 is PUBLISHED after 6\.0s\./)
    assert.equal(reads.length, 3)
    assert.deepEqual(reads[0], { tool: 'get_voucher', args: { voucherId: 'v1' } })
    assert.equal(queries.length, 0)
    assert.match(text, /"verdict":"CONFIRMED","level":"L1"/)
    assert.match(text, /Note: the result above shows the state before the chain step\. The latest publishStatus is PUBLISHED \(read with get_voucher after 6\.0s\)/)
  })

  it('reads the chain and reports L2 with the explorer link when ids are exposed', async () => {
    const { sensor, queries } = harness({
      policy: WITH_DIGEST,
      statuses: [{ publishStatus: 'PUBLISHED', suiTermsId: '0xterms', publishDigest: 'Dg1' }],
      graphql: () => ({
        body: {
          data: {
            transaction: { effects: { status: 'SUCCESS', checkpoint: { sequenceNumber: 413801054 } } },
            object: { asMoveObject: { contents: { type: { repr: '0xpkg::voucher_terms::VoucherTerms' } } } },
          },
        },
      }),
    })
    const text = await prepareAndCommit(sensor)
    assert.match(text, /CONFIRMED on sui-testnet \(L2: the chain itself shows it\)/)
    assert.match(text, /object 0xterms \(0xpkg::voucher_terms::VoucherTerms\)/)
    assert.match(text, /transaction Dg1 · checkpoint 413801054/)
    assert.match(text, /explorer: https:\/\/suiscan\.xyz\/testnet\/tx\/Dg1/)
    assert.match(queries[0], /transaction\(digest: "Dg1"\)/)
    assert.match(queries[0], /object\(address: "0xterms"\)/)
  })

  it('reaches L2 from the object alone, the way OctaP exposes it', async () => {
    const { sensor, queries } = harness({
      statuses: [{ publishStatus: 'PUBLISHED', suiTermsId: '0x18d3' }],
      graphql: () => ({ body: { data: { object: { asMoveObject: { contents: { type: { repr: '0xpkg::voucher_terms::VoucherTerms' } } } } } } }),
    })
    const text = await prepareAndCommit(sensor)
    assert.match(text, /\(L2: the chain itself shows it\)/)
    assert.match(text, /explorer: https:\/\/suiscan\.xyz\/testnet\/object\/0x18d3/)
    assert.doesNotMatch(queries[0], /transaction\(/)
  })

  it('stays at L1 and says why when the chain check fails', async () => {
    const { sensor } = harness({
      policy: WITH_DIGEST,
      statuses: [{ publishStatus: 'PUBLISHED', publishDigest: 'Dg2' }],
      graphql: () => ({ body: { errors: [{ message: 'rate limited' }] } }),
    })
    const text = await prepareAndCommit(sensor)
    assert.match(text, /\(L1:/)
    assert.match(text, /chain check: rate limited/)
  })

  it('does not raise to L2 when the transaction failed on chain', async () => {
    const { sensor } = harness({
      policy: WITH_DIGEST,
      statuses: [{ publishStatus: 'PUBLISHED', publishDigest: 'Dg3' }],
      graphql: () => ({ body: { data: { transaction: { effects: { status: 'FAILURE', checkpoint: null } } } } }),
    })
    const text = await prepareAndCommit(sensor)
    assert.match(text, /\(L1:/)
    assert.match(text, /chain check: transaction status FAILURE/)
  })

  it('reports NOT CONFIRMED after the timeout and tells the model not to claim it', async () => {
    const { sensor, reads } = harness({ statuses: ['PUBLISHING'] })
    const text = await prepareAndCommit(sensor)
    // reads at 0s, 3s, … 45s: the last check lands on the limit itself
    assert.match(text, /^\[chain-sensor\] NOT CONFIRMED — activate_voucher v1 is still PUBLISHING after 45\.0s \(limit 45s\)/)
    assert.match(text, /Do NOT report it as done/)
    assert.equal(reads.length, 16)
  })

  it('reports FAILED as soon as the system says so', async () => {
    const { sensor } = harness({ statuses: ['PUBLISHING', 'FAILED'] })
    assert.match(await prepareAndCommit(sensor), /^\[chain-sensor\] FAILED — activate_voucher v1 reached FAILED after 3\.0s/)
  })

  it('reports CANCELLED when the turn is cancelled', async () => {
    const { sensor } = harness({ statuses: ['PUBLISHING'] })
    const controller = new AbortController()
    controller.abort()
    assert.match(await prepareAndCommit(sensor, { extra: { signal: controller.signal } }), /^\[chain-sensor\] CANCELLED/)
  })

  it('reports UNKNOWN TARGET when the commit result has no id at targetPath', async () => {
    const { sensor, reads } = harness({ statuses: ['PUBLISHED'] })
    assert.match(await prepareAndCommit(sensor, { commitResult: { done: true } }), /UNKNOWN TARGET/)
    assert.equal(reads.length, 0)
  })

  it('follows a flow added to the policy only (approve_voucher)', async () => {
    const { sensor } = harness({ statuses: ['PUBLISHED'] })
    assert.match(await prepareAndCommit(sensor, { tool: 'approve_voucher' }), /CONFIRMED .* approve_voucher v1/)
  })

  it('leaves commits of changes with no on-chain rule alone', async () => {
    const { sensor, reads } = harness({ statuses: ['PUBLISHED'] })
    assert.equal(await prepareAndCommit(sensor, { tool: 'create_voucher' }), undefined)
    assert.equal(reads.length, 0)
  })

  it('leaves failed or blocked commits alone', async () => {
    const { sensor, reads } = harness({ statuses: ['PUBLISHED'] })
    await sensor.postExecute(call('activate_voucher', {}), mcp({ confirmationId: 'c9', summary: 's' }), accept)
    const failed = { isError: true, error: { message: 'denied' }, content: [{ type: 'text', text: 'Error: denied' }] }
    assert.deepEqual(await sensor.postExecute(call('confirm_change', { confirmationId: 'c9' }), failed, accept), { kind: 'accept' })
    const blocked = { kind: 'block', feedback: [] }
    assert.equal(await sensor.postExecute(call('confirm_change', { confirmationId: 'c9' }), mcp({ voucher: { voucherId: 'v1' } }), async () => blocked), blocked)
    assert.equal(reads.length, 0)
  })

  it('after a restart, finds the preparing tool in the conversation DSH rebuilt', async () => {
    const { sensor } = harness({ statuses: ['PUBLISHED'] })
    const history = [
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'mcp__octap__activate_voucher', arguments: '{"voucherId":"v1"}' }] },
      { role: 'tool', source: { kind: 'tool', callId: 't1' }, content: [{ type: 'text', text: '{"confirmationId":"r1","summary":"Activate"}' }] },
    ]
    const resumed = { session: { deriveMessages: () => history } }
    const decision = await sensor.postExecute({ name: 'mcp__octap__confirm_change', arguments: { confirmationId: 'r1' }, agent: resumed }, mcp({ voucher: { voucherId: 'v1' } }), accept)
    assert.match(decision.content.at(-1).text, /^\[chain-sensor\] CONFIRMED .* activate_voucher v1/)
  })

  it('keeps content an inner listener already set, and only appends', async () => {
    const { sensor } = harness({ statuses: ['PUBLISHED'] })
    await sensor.postExecute(call('activate_voucher', {}), mcp({ confirmationId: 'c1', summary: 's' }), accept)
    const inner = async () => ({ kind: 'accept', content: [{ type: 'text', text: 'redacted body' }] })
    const decision = await sensor.postExecute(call('confirm_change', { confirmationId: 'c1' }), mcp({ voucher: { voucherId: 'v1' } }), inner)
    assert.equal(decision.content[0].text, 'redacted body')
    assert.match(decision.content[1].text, /^\[chain-sensor\] CONFIRMED/)
  })
})
