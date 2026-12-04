---
name: chain-ops
description: Make a change on a blockchain-backed system through its MCP server, safely — prepare it, get the user's yes, commit once, and report the on-chain verdict with evidence. Use for any create, activate, approve, pause, update or delete request.
---

# Changing a blockchain-backed system

Follow these steps for every change. Reads need none of them.

1. **Read first.** Look up the current state with a read tool (for a voucher, `get_voucher` or
   `list_vouchers`) so the change is based on facts, not on what the user remembers.
2. **Check the rules** in AGENTS.md before preparing: the 24-hour use window, frozen fields after
   publishing, units. If the request breaks one, say so and propose a valid version instead.
3. **Prepare.** Call the write tool once. It returns a `summary` and a `confirmationId`.
4. **Show and ask.** Tell the user the summary in plain words, what will be irreversible (terms
   published on-chain cannot change), and ask for a clear yes. Stop here until they answer.
5. **Commit once.** After a yes, call `confirm_change` with that `confirmationId`. A person approves
   it again in the approval card; that is expected. If it is rejected or refused, stop and report.
   Never retry a commit on your own.
6. **Read the verdict.** For a change that goes on-chain, find the `[chain-sensor]` block in the
   result and act on it as AGENTS.md says (CONFIRMED / NOT CONFIRMED / FAILED). Use its latest
   status, not the fields of the commit result above it.
7. **Report with evidence.** Give the outcome, the object id and explorer link when confirmed, and
   what the user can do next. Keep it short.

## Several changes in one request

Prepare and confirm them one at a time, each with its own summary and approval. Stop at the first
failure and ask before going on. The harness allows only a few commits per turn.
