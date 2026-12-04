// Scripted approver for verification runs (never load it in real use). It answers DSH approval
// requests the way a case needs: `allow` → allowed-once, `reject` → rejected, `none` → no answer, so
// DSH falls back to "unavailable" exactly as when no person is there. Every request is appended to
// `config.log` as one JSON line, so the runner can count what a person would have been asked.
import { appendFileSync } from 'node:fs'

export const name = 'dsh-chain-mcp-verify-approver'

export function apply(ctx, config) {
  const decision = config?.decision ?? 'none'
  const log = config?.log
  ctx.on('approval/request', async (request, next) => {
    if (log) {
      appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), toolName: request.toolName, reason: request.reason ?? null, decision })}\n`)
    }
    if (decision === 'allow') return 'allowed-once'
    if (decision === 'reject') return 'rejected'
    return next()
  })
}
