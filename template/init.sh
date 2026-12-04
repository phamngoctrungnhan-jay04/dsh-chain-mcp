#!/usr/bin/env bash
# Checks that everything this harness relies on is up before a DSH session.
# Exits 1 when something the agent cannot work without is missing; warnings do not fail.
# Set MCP_URL (and optionally POLICY, PACK_DIR) before running, or edit the defaults below.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
POLICY="${POLICY:-$HERE/chain-policy.yaml}"
MCP_URL="${MCP_URL:-https://mcp.example.com/mcp}"
PACK_DIR="${PACK_DIR:-}"   # a dsh-chain-mcp checkout; empty uses the installed chain-policy-check
SUI_TESTNET_ID="69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD"
SUI_MAINNET_ID="4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S"

failed=0
ok()   { printf '  \033[32mok\033[0m    %s\n' "$1"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; failed=1; }
check_policy() { if [ -n "$PACK_DIR" ]; then node "$PACK_DIR/packages/policy/bin/check.js" "$@"; else npx --no-install chain-policy-check "$@"; fi; }

echo "dsh-chain-mcp · init"

# 1. Node: DSH 0.2.3 needs ^24.22.3 or >=26.13.1
node_version="$(node -p 'process.versions.node' 2>/dev/null || echo 0.0.0)"
if node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); process.exit((a===24&&(b>22||(b===22&&c>=3)))||(a===26&&(b>13||(b===13&&c>=1)))||a>26?0:1)' 2>/dev/null; then
  ok "node $node_version"
else
  fail "node $node_version — DSH 0.2.3 needs ^24.22.3 or >=26.13.1"
fi

# 2. Policy is valid
if summary="$(check_policy "$POLICY" 2>&1)"; then ok "policy: ${summary#ok }"; else fail "policy:"; echo "$summary" | sed 's/^/        /'; fi
network="$(sed -n 's/^  network: *\([^ #]*\).*/\1/p' "$POLICY" | head -1)"
graphql="$(sed -n 's/^  graphql: *\([^ #]*\).*/\1/p' "$POLICY" | head -1)"

# 3. The MCP server answers; with OAuth it asks for sign-in with 401 + WWW-Authenticate
headers="$(curl -s -D - -o /dev/null -m 5 -X POST -H 'content-type: application/json' -d '{}' "$MCP_URL")"
status="$(echo "$headers" | head -1 | awk '{print $2}')"
if [ "$status" = 401 ] && echo "$headers" | grep -qi '^www-authenticate:'; then ok "MCP $MCP_URL (OAuth sign-in offered)"
elif [ -n "$status" ]; then warn "MCP $MCP_URL answered $status (fine with a fixed token; OAuth servers answer 401)"
else fail "MCP $MCP_URL does not answer"; fi

# 4. The chain the policy names is reachable and is the network the policy says
if [ -n "$graphql" ]; then
  chain_id="$(curl -s -m 10 "$graphql" -H 'content-type: application/json' -d '{"query":"{ chainIdentifier }"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).data.chainIdentifier)}catch{console.log("")}})')"
  case "$chain_id" in
    "$SUI_TESTNET_ID") [[ "$network" == *testnet* ]] && ok "chain $graphql is Sui testnet" || fail "policy says $network but $graphql is Sui testnet" ;;
    "$SUI_MAINNET_ID") [[ "$network" == *mainnet* ]] && warn "chain $graphql is Sui MAINNET" || fail "policy says $network but $graphql is Sui MAINNET" ;;
    "") fail "chain $graphql is not reachable — the sensor can only report L1" ;;
    *) warn "chain $graphql is $chain_id (not Sui testnet or mainnet)" ;;
  esac
else
  warn "policy has no chain.graphql — the sensor will not read the chain (L1 only)"
fi

# 5. Model key (DSH also reads keys saved on its Settings page)
[ -n "${OPENAI_API_KEY:-}" ] && ok "OPENAI_API_KEY is set" || warn "OPENAI_API_KEY is not set in this shell — fine if the key is saved in DSH"

# 6. Project state the agent reads at the start of a session
missing=0
for file in AGENTS.md feature_list.json progress.md .dsh/skills/chain-ops/SKILL.md harness/cordis.yml; do
  [ -f "$HERE/$file" ] || { fail "missing $file"; missing=1; }
done
[ "$missing" = 0 ] && ok "AGENTS.md, feature_list.json, progress.md, skill and harness/cordis.yml are in place"
grep -q '<' "$HERE/AGENTS.md" 2>/dev/null && warn "AGENTS.md still has <placeholders> to fill in"

echo
[ "$failed" = 0 ] && echo "ready" || echo "not ready — fix the FAIL lines above"
exit "$failed"
