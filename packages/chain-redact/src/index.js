// @ts-check
/**
 * dsh-chain-redact: masks what a tool's `redact` list in chain-policy.yaml names, in the result the
 * model sees. DSH writes that same content to the session log, so the values never reach the log
 * either (DSH logs the post-execute content). JSON results are masked by field name, which cannot
 * mistake an amount or a date for a phone number; free text is masked by pattern for what has an
 * unambiguous shape (emails, JWTs, Sui private keys, `sk-` API keys).
 *
 * Register it as a normal listener, never with `prepend`: DSH's spill policy is the outermost
 * post-execute listener and must receive the masked content.
 */
import { classify, loadPolicySync } from '../../policy/src/index.js'

export const name = 'dsh-chain-redact'

/** @typedef {import('@dsh-chain-mcp/policy').Policy} Policy */
/** @typedef {import('@dsh-chain-mcp/policy').RedactKind} RedactKind */
/** @typedef {{ type: string, text?: string }} Block */

/** Field names (lower case, without _ or -) that hold each kind of value. */
const FIELDS = /** @type {Record<RedactKind, string[]>} */ ({
  email: ['email', 'emailaddress', 'mail'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'tel', 'telephone'],
  apiKey: ['apikey', 'secret', 'clientsecret', 'token', 'accesstoken', 'refreshtoken'],
  mnemonic: ['mnemonic', 'seedphrase', 'recoveryphrase'],
  privateKey: ['privatekey', 'secretkey', 'signingkey'],
  jwt: ['jwt', 'idtoken'],
})

/** Patterns for values with an unambiguous shape, used in free text. */
const PATTERNS = /** @type {Partial<Record<RedactKind, RegExp>>} */ ({
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
  jwt: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  privateKey: /\bsuiprivkey1[0-9a-z]{20,}\b/g,
  apiKey: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{16,}\b/g,
})

/**
 * Mask one text block.
 * @param {string} text
 * @param {RedactKind[]} kinds
 * @returns {{ text: string, count: number }}
 */
export function redactText(text, kinds) {
  let count = 0
  const fields = new Set(kinds.flatMap((kind) => FIELDS[kind]))
  /** @param {unknown} value @returns {unknown} */
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          const normalized = key.toLowerCase().replace(/[_-]/g, '')
          if (fields.has(normalized) && item !== null && item !== '' && typeof item !== 'object') {
            count += 1
            return [key, `[redacted ${normalized}]`]
          }
          return [key, walk(item)]
        }),
      )
    }
    if (typeof value === 'string') return byPattern(value)
    return value
  }
  /** @param {string} value */
  const byPattern = (value) => {
    let out = value
    for (const kind of kinds) {
      const pattern = PATTERNS[kind]
      if (pattern) out = out.replace(pattern, () => (count += 1, `[redacted ${kind}]`))
    }
    return out
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { text: JSON.stringify(walk(JSON.parse(text)), null, 2), count }
    } catch {
      // not JSON after all
    }
  }
  return { text: byPattern(text), count }
}

/**
 * @param {Policy} policy
 */
export function createRedactor(policy) {
  /**
   * `tools/post-execute`.
   * @template {{ kind: string, content?: Block[], feedback?: Block[] }} D
   * @param {{ name: string }} exec
   * @param {{ content?: Block[] }} result
   * @param {() => Promise<D>} next
   * @returns {Promise<D>}
   */
  async function postExecute(exec, result, next) {
    const decision = await next()
    const seen = classify(policy, exec.name)
    const kinds = seen.managed ? (seen.rule?.redact ?? []) : []
    if (kinds.length === 0) return decision
    const mask = (/** @type {Block[]} */ blocks) => blocks.map((block) => (block.type === 'text' && typeof block.text === 'string' ? { ...block, text: redactText(block.text, kinds).text } : block))
    if (decision.kind === 'block' && decision.feedback) return { ...decision, feedback: mask(decision.feedback) }
    if (decision.kind !== 'accept' || 'value' in decision) return decision
    return { ...decision, content: mask(decision.content ?? result.content ?? []) }
  }
  return { postExecute }
}

/**
 * @param {any} ctx - Cordis context
 * @param {{ policy?: string }} config - `policy`: path to chain-policy.yaml (default: $DSH_CHAIN_POLICY)
 */
export function apply(ctx, config) {
  const path = config?.policy ?? process.env.DSH_CHAIN_POLICY
  if (!path) throw new Error('dsh-chain-redact: set config.policy (or DSH_CHAIN_POLICY) to the path of chain-policy.yaml; a relative path is read from the directory DSH starts in')
  const redactor = createRedactor(loadPolicySync(path))
  ctx.on('tools/post-execute', (exec, result, next) => redactor.postExecute(exec, result, next))
}
