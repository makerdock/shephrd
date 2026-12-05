#!/usr/bin/env bash
# The client-only Mac's path against a throwaway server: full-scope pairing link → pinned TLS → token → full routes.
set -u
cd "$(dirname "$0")/../../.."   # repo root. The server under test: API on 127.0.0.1:4891 (SHEPHRD_LAN=1)
S=${SRV:?set SRV to the throwaway server dir}
say() { printf '\n\033[1;36m$ %s\033[0m\n' "$*"; }
say "shephrd pair --scope full --json   # on the box"
J=$(SHEPHRD_PORT=4891 npm run -s pair -- --scope full --json); echo "$J"
LINK=$(node -e 'console.log(JSON.parse(process.argv[1]).link)' "$J")
read -r URL CODE FP < <(node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get("url"),u.searchParams.get("code"),u.searchParams.get("fp"))' "$LINK")
echo "link → url=$URL code=$CODE"
say "openssl: the listener's certificate SHA-256 == the link's fp (what the Mac pins)"
REAL=$(echo | openssl s_client -connect "${URL#https://}" 2>/dev/null | openssl x509 -outform DER | sha256sum | cut -d' ' -f1)
echo "cert $REAL"; echo "link $FP"; [ "$REAL" = "$FP" ] && echo "✓ pinned fingerprint matches"
say "POST $URL/lan/pair {code, deviceName: \"MacBook (client)\"}   # MacModeView → connectAsClient"
P=$(curl -sk -X POST "$URL/lan/pair" -H 'Content-Type: application/json' -d "{\"code\":\"$CODE\",\"deviceName\":\"MacBook (client)\"}")
echo "$P" | node -e 'const p=JSON.parse(require("fs").readFileSync(0));console.log(JSON.stringify({token:p.token.slice(0,17)+"…",deviceId:p.deviceId,scope:p.scope,expiresInDays:Math.round((p.expiresAt-Date.now())/864e5),server:p.server}))'
T=$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$P")
code() { curl -sk -o /dev/null -w '%{http_code}' "$@"; }
say "Full-scope routes the Mac app uses, over the pinned listener with the token"
printf '%-58s %s\n' "GET  /api/state"                        "$(code -H "Authorization: Bearer $T" "$URL/api/state")"
printf '%-58s %s\n' "GET  /api/lan/me"                       "$(curl -sk -H "Authorization: Bearer $T" "$URL/api/lan/me" | head -c 120)"
printf '%-58s %s\n' "GET  /api/settings (phone allowlist too)" "$(code -H "Authorization: Bearer $T" "$URL/api/settings")"
printf '%-58s %s\n' "GET  /api/orchestrator/model (not on the phone list)" "$(code -H "Authorization: Bearer $T" "$URL/api/orchestrator/model")"
printf '%-58s %s\n' "GET  /api/playbook (not on the phone list)" "$(code -H "Authorization: Bearer $T" "$URL/api/playbook")"
printf '%-58s %s\n' "POST /api/lan/pairing {scope:full}  # Settings → Pair a Mac" "$(code -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -d '{"scope":"full"}' "$URL/api/lan/pairing")"
printf '%-58s %s\n' "DELETE /api/lan/pairing" "$(code -X DELETE -H "Authorization: Bearer $T" "$URL/api/lan/pairing")"
say "What stays refused"
printf '%-58s %s\n' "PUT  /api/lan {enabled:false} (switch off own access)" "$(code -X PUT -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -d '{"enabled":false}' "$URL/api/lan")"
printf '%-58s %s\n' "GET  /api/state without a token"        "$(code "$URL/api/state")"
printf '%-58s %s\n' "GET  /api/state with a bad token"        "$(code -H "Authorization: Bearer 0123456789abcdef.nope" "$URL/api/state")"
printf '%-58s %s\n' "GET  /api/state with an Origin header"   "$(code -H "Authorization: Bearer $T" -H 'Origin: https://evil.example' "$URL/api/state")"
printf '%-58s %s\n' "GET  /api/state, Host: evil.example"     "$(code -H "Authorization: Bearer $T" -H 'Host: evil.example' "$URL/api/state")"
printf '%-58s %s\n' "localhost API from off-box Host (guard.ts unchanged)" "$(code -H 'Host: 100.121.84.20:4891' http://127.0.0.1:4891/api/state)"
say "A phone token on the same listener (narrow scope) for comparison"
PJ=$(SHEPHRD_PORT=4891 npm run -s pair -- --json); PC=$(node -e 'console.log(JSON.parse(process.argv[1]).code)' "$PJ")
PT=$(curl -sk -X POST "$URL/lan/pair" -H 'Content-Type: application/json' -d "{\"code\":\"$PC\",\"deviceName\":\"iPhone\"}" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).token)')
printf '%-58s %s\n' "phone: GET /api/state" "$(code -H "Authorization: Bearer $PT" "$URL/api/state")"
printf '%-58s %s\n' "phone: GET /api/playbook" "$(code -H "Authorization: Bearer $PT" "$URL/api/playbook")"
printf '%-58s %s\n' "phone: POST /api/lan/pairing {scope:full}" "$(code -X POST -H "Authorization: Bearer $PT" -H 'Content-Type: application/json' -d '{"scope":"full"}' "$URL/api/lan/pairing")"
say "tail -3 \$DATA/remote-audit.jsonl   # every full-scope write, before it runs"
tail -3 $S/data/remote-audit.jsonl
