# Progress — dsh-chain-mcp on OctaP

Handoff notes between sessions. Newest first. One line per verified fact, with its evidence.

## Environment

- OctaP Core `http://localhost:3001` and its worker, MCP `http://localhost:4100/mcp` (`serve-http`,
  OAuth with `mcp:write`, persona BUSINESS_OWNER), Sui testnet, organization "Thread & Co. Local".
- DSH 0.2.3-alpha.3, model `openai/gpt-5.4-mini`. Run `./init.sh` before a session.

## Log

- 2026-12-04 08:55 — Re-activated SENSOR-1 after the network came back: `[chain-sensor] CONFIRMED`
  L2 in 6.2s, object `0x0ab7c74e31458eaad2dd22e9b25b152cd98d4e244aa88bedfa058bc1b0394433`
  (`voucher_terms::VoucherTerms`); DB `ACTIVE / PUBLISHED`. The agent reported done with the link,
  but repeated the stale `DRAFT / PUBLISHING` from the commit result → rule added to AGENTS.md and a
  "latest status" note added to the verdict.
- 2026-12-04 08:49 — Activated SENSOR-1 while the worker could not reach Sui: OctaP answered
  `done: true`, the sensor reported `FAILED` after 12.3s, the agent said it failed. Real failure,
  not staged.
- 2026-12-04 08:47 — Approval card showed OctaP's own summary and digest; the agent skipped asking
  in chat ("…then activate it") and the guard still stopped for a person.
- 2026-12-04 04:26 — Probe: rejected commit never reached OctaP; approved commit created PROBE-TEST2;
  `revoke_api_key` denied before OctaP.

## Next

- Build the verify runner (V01–V12) with a scripted approver, so F03, F06, F07, F08 and F11 are
  checked end to end, not only by unit tests.
- chain-redact for F12.
- Measure with and without the pack, on gpt-5.4-mini and gpt-6.2-sol.
