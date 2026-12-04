#!/usr/bin/env node
// Usage: chain-policy-check <chain-policy.yaml>
// Prints a one-line summary and exits 0 when the policy is valid; prints every problem and exits 1 otherwise.
import { PolicyError, loadPolicy } from '../src/index.js'

const path = process.argv[2]
if (!path) {
  console.error('usage: chain-policy-check <chain-policy.yaml>')
  process.exit(2)
}
try {
  const policy = await loadPolicy(path)
  const count = (cls) => Object.values(policy.tools).filter((rule) => rule.class === cls).length
  console.log(
    `ok ${path}: server "${policy.server}" on ${policy.chain.network}; ${count('read')} read, ${count('prepare')} prepare, ` +
      `${count('commit')} commit, ${count('forbidden')} forbidden; on-chain rules: ${Object.keys(policy.onchain).join(', ') || 'none'}`,
  )
} catch (error) {
  console.error(error instanceof PolicyError ? error.message : `cannot read ${path}: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
