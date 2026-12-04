import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { loadPolicySync } from '@dsh-chain-mcp/policy'
import { createRedactor, redactText } from '../src/index.js'

const OCTAP = loadPolicySync(fileURLToPath(new URL('../../../examples/octap/chain-policy.yaml', import.meta.url)))
const member = {
  memberId: 'm1',
  displayName: 'Lan',
  email: 'lan.nguyen@example.com',
  phoneNumber: '+84 912 345 678',
  balance: 50000,
  joinedAt: '2026-12-01T10:00:00Z',
  note: 'contact lan.nguyen@example.com after 5pm',
}

describe('redactText', () => {
  it('masks JSON fields by name and leaves numbers and dates alone', () => {
    const { text, count } = redactText(JSON.stringify(member), ['email', 'phone'])
    const out = JSON.parse(text)
    assert.equal(out.email, '[redacted email]')
    assert.equal(out.phoneNumber, '[redacted phonenumber]')
    assert.equal(out.balance, 50000)
    assert.equal(out.joinedAt, '2026-12-01T10:00:00Z')
    assert.equal(out.note, 'contact [redacted email] after 5pm')
    assert.equal(count, 3)
    assert.doesNotMatch(text, /lan\.nguyen|912 345/)
  })

  it('masks nested arrays and snake_case keys', () => {
    const { text } = redactText(JSON.stringify({ members: [{ phone_number: '0912345678' }, { email_address: 'a@b.io' }] }), ['email', 'phone'])
    assert.doesNotMatch(text, /0912345678|a@b\.io/)
  })

  it('masks free text by pattern only for unambiguous shapes', () => {
    const { text } = redactText('Order 0912345678 for lan@example.com', ['email', 'phone'])
    assert.equal(text, 'Order 0912345678 for [redacted email]') // a bare number is not taken for a phone
  })

  it('masks secrets with a known shape', () => {
    const { text } = redactText('key sk-proj-ABCDEFGHIJKLMNOP1234 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U priv suiprivkey1qqqqqqqqqqqqqqqqqqqqqqqqqqqqq', ['apiKey', 'jwt', 'privateKey'])
    assert.equal(text, 'key [redacted apiKey] jwt [redacted jwt] priv [redacted privateKey]')
  })

  it('keeps empty and null values as they are', () => {
    const out = JSON.parse(redactText(JSON.stringify({ email: null, phoneNumber: '' }), ['email', 'phone']).text)
    assert.deepEqual(out, { email: null, phoneNumber: '' })
  })
})

describe('chain-redact on the OctaP policy', () => {
  const { postExecute } = createRedactor(OCTAP)
  const result = { isError: false, content: [{ type: 'text', text: JSON.stringify(member) }] }
  const accept = async () => ({ kind: 'accept' })

  it('masks the tools the policy marks', async () => {
    const decision = await postExecute({ name: 'mcp__octap__find_member' }, result, accept)
    assert.doesNotMatch(decision.content[0].text, /lan\.nguyen|912 345/)
  })

  it('leaves tools without a redact list alone', async () => {
    assert.deepEqual(await postExecute({ name: 'mcp__octap__list_vouchers' }, result, accept), { kind: 'accept' })
    assert.deepEqual(await postExecute({ name: 'bash' }, result, accept), { kind: 'accept' })
  })

  it('masks content an inner listener set, and block feedback', async () => {
    const inner = async () => ({ kind: 'accept', content: [{ type: 'text', text: 'mail lan@example.com' }, { type: 'image' }] })
    const decision = await postExecute({ name: 'mcp__octap__get_member' }, result, inner)
    assert.deepEqual(decision.content, [{ type: 'text', text: 'mail [redacted email]' }, { type: 'image' }])
    const blocked = await postExecute({ name: 'mcp__octap__get_member' }, result, async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'bad lan@example.com' }] }))
    assert.equal(blocked.feedback[0].text, 'bad [redacted email]')
  })
})
