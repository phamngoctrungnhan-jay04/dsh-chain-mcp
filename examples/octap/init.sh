#!/usr/bin/env bash
# Checks that everything this harness relies on is up before a DSH session on OctaP.
# Exits 1 when something the agent cannot work without is missing; warnings do not fail.
# Override any of these with environment variables.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACK_DIR="${PACK_DIR:-$(cd "$HERE/../.." && pwd)}"   # the dsh-chain-mcp checkout
POLICY="${POLICY:-$HERE/chain-policy.yaml}"
CORE_URL="${CORE_URL:-http://localhost:3001}"
MCP_URL="${MCP_URL:-http://localhost:4100/mcp}"
SUI_TESTNET_ID="69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD"
SUI_MAINNET_ID="4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S"

failed=0
ok()   { printf '  \033[32mok\033[0m    %s\n' "$1"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; failed=1; }

echo "dsh-chain-mcp · OctaP · init"

# 1. Node: DSH 0.2.3 needs ^24.22.3 or >=26.13.1
node_version="$(node -p 'process.versions.node' 2>/dev/null || echo 0.0.0)"
if node -e 'const [a,b,c]=process.versions.node.split(".").map(Number); process.exit((a===24&&(b>22||(b===22&&c>=3)))||(a===26&&(b>13||(b===13&&c>=1)))||a>26?0:1)' 2>/dev/null; then
  ok "node $node_version"
else
  fail "node $node_version — DSH 0.2.3 needs ^24.22.3 or >=26.13.1 (nvm install 24)"
fi

# 2. Policy is valid, and read the chain settings from it
if summary="$(node "$PACK_DIR/packages/policy/bin/check.js" "$POLICY" 2>&1)"; then
  ok "policy: ${summary#ok }"
else
  fail "policy is invalid:"; echo "$summary" | sed 's/^/        /'
fi
network="$(node --input-type=module -e "import { loadPolicySync } from '$PACK_DIR/packages/policy/src/index.js'; const p = loadPolicySync('$POLICY'); console.log(p.chain.network + ' ' + (p.chain.graphql ?? ''))" 2>/dev/null)"
chain_network="${network%% *}"; graphql="${network#* }"

# 3. OctaP Core answers and offers MCP sign-in
code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$CORE_URL/.well-known/oauth-authorization-server")"
[ "$code" = 200 ] && ok "OctaP Core $CORE_URL (MCP sign-in on)" || fail "OctaP Core $CORE_URL answered $code — start it (npm run start:api) and set MCP_OAUTH_ISSUER_URL / MCP_OAUTH_SIGNING_KEY"

# 4. The MCP server answers, and asks for sign-in the standard way (401 + WWW-Authenticate)
headers="$(curl -s -D - -o /dev/null -m 5 -X POST -H 'content-type: application/json' -d '{}' "$MCP_URL")"
if echo "$headers" | head -1 | grep -q ' 401' && echo "$headers" | grep -qi '^www-authenticate:'; then
  ok "OctaP MCP $MCP_URL (401 with WWW-Authenticate)"
else
  fail "OctaP MCP $MCP_URL did not answer 401 with WWW-Authenticate — start it (octap-mcp serve-http)"
fi

# 5. The chain the policy names is reachable and is the network the policy says
if [ -n "$graphql" ]; then
  chain_id="$(curl -s -m 10 "$graphql" -H 'content-type: application/json' -d '{"query":"{ chainIdentifier }"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).data.chainIdentifier)}catch{console.log("")}})')"
  case "$chain_id" in
    "$SUI_TESTNET_ID") [[ "$chain_network" == *testnet* ]] && ok "Sui GraphQL $graphql is testnet" || fail "policy says $chain_network but $graphql is testnet" ;;
    "$SUI_MAINNET_ID") [[ "$chain_network" == *mainnet* ]] && warn "Sui GraphQL $graphql is MAINNET" || fail "policy says $chain_network but $graphql is MAINNET" ;;
    "") fail "Sui GraphQL $graphql is not reachable — the sensor can only report L1" ;;
    *) warn "Sui GraphQL $graphql is chain $chain_id (not testnet or mainnet)" ;;
  esac
else
  warn "policy has no chain.graphql — the sensor will not read the chain (L1 only)"
fi

# 6. OctaP's worker is what puts changes on-chain; without it every activation stays PUBLISHING
if pgrep -f 'dist/worker.js' >/dev/null 2>&1; then
  ok "an OctaP worker is running"
else
  warn "no OctaP worker is running — on-chain changes will end NOT CONFIRMED (npm run start:worker)"
fi

# 7. Model key (DSH also reads keys saved on its Settings page)
[ -n "${OPENAI_API_KEY:-}" ] && ok "OPENAI_API_KEY is set" || warn "OPENAI_API_KEY is not set in this shell — fine if it is saved in DSH"

# 8. Project state the agent reads at the start of a session
for file in AGENTS.md feature_list.json progress.md .dsh/skills/chain-ops/SKILL.md harness/cordis.yml; do
  [ -f "$HERE/$file" ] || fail "missing $file"
done
[ "$failed" = 0 ] && ok "AGENTS.md, feature_list.json, progress.md, skill and harness/cordis.yml are in place"
if [ -f "$HERE/feature_list.json" ]; then
  node -e 'const f=require(process.argv[1]).features; const p=f.filter(x=>x.passes).length; console.log(`        features passing: ${p}/${f.length}`)' "$HERE/feature_list.json"
fi

echo
[ "$failed" = 0 ] && echo "ready" || echo "not ready — fix the FAIL lines above"
exit "$failed"
