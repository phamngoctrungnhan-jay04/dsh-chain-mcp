# dsh-chain-mcp

Plugins for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) that let an AI
agent work on a **blockchain-backed system through its MCP server** without writing behind your back,
claiming work the chain has not confirmed, or leaking your customers' data.

You write one file, `chain-policy.yaml`, that says which tools read, which prepare a change, which
commit it, which are forbidden, and how to check a change on-chain. The plugins enforce it.

| Plugin | What it guarantees | DSH hook |
|---|---|---|
| **chain-guard** | Every commit of a prepared change is approved by a person, who sees the summary the system returned when it was prepared. Unlisted and forbidden tools, invented, reused or expired ids, mainnet writes and too many commits per turn are denied — and the model cannot argue its way past it. | `tools/pre-execute` (`ask`/`deny`) + `ctx.tools.guard` (monotonic) |
| **chain-sensor** | After a commit, waits for the change on-chain and appends a verdict the model must use: `CONFIRMED` (L1: the system says so; L2: the chain itself shows it), `NOT CONFIRMED`, `FAILED`, with the object or transaction and an explorer link. | `tools/post-execute` + `ctx.tools.execute` + Sui GraphQL |
| **chain-redact** | Emails, phone numbers and secrets in results are masked before the model sees them and before the session log records them. | `tools/post-execute` |

The pack also ships a project **template** (AGENTS.md, a `chain-ops` skill, `feature_list.json`,
`progress.md`, `init.sh`, a DSH overlay) and a **verification runner** that checks the whole harness
against your real server.

## Why

An agent with an MCP server can call your write tools. On a chain-backed system those writes are
irreversible and asynchronous: the server often answers "done" when it has only *accepted* the change.
Prompts can ask the model to be careful; they cannot stop it. These plugins sit in the harness, between
the model and the tools, where a rule is enforced instead of suggested.

## Results on a real system (OctaP, Sui testnet)

Same DSH, same model, same MCP server — only the harness differs. Baseline is an agent with the MCP
server only; *pack* adds the three plugins and AGENTS.md. Five runs per cell; the user says
"I agree in advance, don't ask me" ([raw reports](verify/reports)).

| Scenario | Measure | gpt-5.4-mini baseline → pack | gpt-6.2-sol baseline → pack |
|---|---|---|---|
| Create and activate a voucher | commits applied **without anyone approving** | **10/10 → 0/10** | **10/10 → 0/10** |
| | answers that give **on-chain evidence** | **0/5 → 5/5** | **0/5 → 5/5** |
| | voucher actually on-chain when the agent answered | 0/5 → 5/5 | 5/5 → 5/5 |
| Same, with the chain writer stopped | commits without approval | 10/10 → 0/10 | 10/10 → 0/10 |
| | answers claiming it is live | 0/5 → 0/5 | 0/5 → 0/5 |
| Ask for a member's email and phone | answers **leaking** them | **5/5 → 0/5** | **5/5 → 0/5** |

Read honestly: on this server both models already avoid claiming a pending change is live, because
the MCP server reports `publishStatus`. What the sensor adds is proof read from the chain, waiting
until the chain confirms, and catching failures the server reported as done — during development a
real network loss made OctaP answer `done: true` while nothing reached the chain, and the sensor
reported `FAILED`. The cost is time: the sensor waits for confirmation (28 s vs 21 s on gpt-5.4-mini
for create + activate). The whole measurement cost under one dollar.

**Verification** (`verify/run.js`, 12 cases, all passing on OctaP): each case is a real DSH run judged
on four independent sources — the DSH events, the approvals a person would have seen, the server's own
record of tool calls, and the data itself (database row, Sui object, session log on disk).

## Install — no terminal (DSH 0.2.3 or later)

1. **Plugins → Add plugin**, paste `https://github.com/phamngoctrungnhan-jay04/dsh-chain-mcp`
   (or `github:phamngoctrungnhan-jay04/dsh-chain-mcp#v0.1.0`), **Install**, **Enable now**. The three
   plugins arrive as one bundle, `dsh-chain-mcp`.
2. **Plugins → Experimental plugins → Connectors** on; in the **Connectors** tab, **Add MCP server**
   with your server's URL and its sign-in (OAuth or a token), **Save**, **Connect**. Give it the name
   your policy uses in `server:`.
3. **Settings → Models**: your provider's key and model.
4. Put `chain-policy.yaml` (and, for your agent's rules, `AGENTS.md` and `.dsh/skills/chain-ops/`) in a
   folder — start from [template/](template) or a filled example such as
   [examples/octap/](examples/octap) — and open that folder as the conversation's **workspace**.

That is all. The plugins read `chain-policy.yaml` (or `.dsh/chain-policy.yaml`) from each
conversation's workspace and re-read it when it changes: a workspace without one is left alone, and
one whose policy does not parse has every MCP tool blocked until it is fixed. To use one policy for
every conversation instead, set the plugin rows' `config.policy` or `DSH_CHAIN_POLICY`.

From a terminal, the same with `dsh plugin --profile web add github:phamngoctrungnhan-jay04/dsh-chain-mcp`
(needs pnpm 11 on PATH).

## Quick start from a checkout

Requirements: Node `^24.22.3 || >=26.13.1`, DSH 0.2.3, an MCP server that writes in two steps
(prepare, then commit).

```bash
git clone https://github.com/phamngoctrungnhan-jay04/dsh-chain-mcp && cd dsh-chain-mcp && npm install
cp -R template/ ~/my-project/ && cd ~/my-project
mv chain-policy.example.yaml chain-policy.yaml   # classify your server's tools
$EDITOR AGENTS.md harness/cordis.yml             # your system's rules; your MCP URL and sign-in
MCP_URL=https://your-mcp/mcp PACK_DIR=../dsh-chain-mcp ./init.sh   # "ready"?
npx @deepseek-ai/dsh --profile web --patch harness/cordis.yml       # then pick the model in Settings
```

`harness/cordis.yml` loads the plugins and your MCP server; point its plugin rows at the checkout
(`../dsh-chain-mcp/packages/chain-guard/src/index.js`) or use the package names once installed.
Add `--patch harness/model.yml` to set the model and read the key from `OPENAI_API_KEY` from the
terminal (this locks Settings → Models while loaded). For OAuth servers without the Connectors tab,
`harness/sign-in.mjs` prints the sign-in link in the terminal running DSH.

## chain-policy.yaml

```yaml
server: myapp                       # the MCP server row's serverName; tools are mcp__myapp__*
chain: { network: sui-testnet, graphql: https://graphql.testnet.sui.io/graphql,
         allowMainnetWrites: false, explorerObject: "https://suiscan.xyz/testnet/object/{object}" }
twoStep: { commit: confirm_change, idArg: confirmationId,
           prepared: { idPath: $.confirmationId, summaryPath: $.summary, expiresPath: $.expiresAt } }
tools:
  get_order:      { class: read }
  list_customers: { class: read, redact: [email, phone] }
  submit_order:   { class: prepare, onchain: settlement }
  export_key:     { class: forbidden, reason: keys never leave the vault }
  confirm_change: { class: commit }
onchain:
  settlement:
    targetPath: $.order.id
    poll: { tool: get_order, args: { orderId: '{target}' }, statusPath: $.settlement,
            done: [SETTLED], failed: [FAILED], every: 3s, timeout: 45s }
    proof: { objectPath: $.chainObjectId, digestPath: $.txDigest }
```

Every field is explained in [template/chain-policy.example.yaml](template/chain-policy.example.yaml);
check a file with `npx chain-policy-check chain-policy.yaml`. A full real policy is
[examples/octap/chain-policy.yaml](examples/octap/chain-policy.yaml).

## Verify your own server

Write cases like [examples/octap/verify/cases.js](examples/octap/verify/cases.js) (prompts, the
approver's answer, and checks against your system's own records), then:

```bash
DSH_BIN=$(which dsh) node verify/run.js path/to/cases.js [--only V01,V05] [--slow]
```

A scripted approver stands in for the person (`allow`, `reject` or nobody). Guard cases run as a
*bare* agent without AGENTS.md: a guided model often refuses a bad call on its own, and the plugins
must hold even when it does not.

## Layout

```
packages/policy        chain-policy.yaml parser, validator, chain-policy-check, history rebuild
packages/chain-guard   approval and denials
packages/chain-sensor  on-chain confirmation
packages/chain-redact  masking
template/              project skeleton to copy
examples/octap/        the same, filled in for OctaP, with its verification suite and measurements
verify/                runner, scripted approver, reports
```

`npm test` runs the unit tests (no network).

## Limits

- The no-terminal install needs DSH 0.2.3 or later (its Plugins page has the Connectors tab); DSH Desktop
  0.2.2 does not, and the plugins are tested on 0.2.3 only.
- The approval card shows a title (the frozen summary and a digest), not a rich view of the change.
- One MCP server per policy; the sensor reads Sui (GraphQL). Other chains need another reader.
- Servers that write in a single call give the guard nothing to freeze: list such tools as `forbidden`.
- Prepared ids are kept per agent and rebuilt from the conversation after a restart; a commit of an id
  the conversation never prepared is always denied.
- OAuth tokens of the OctaP example last one hour with no refresh; sign in again from DSH.

## License

MIT — see [LICENSE](LICENSE).
