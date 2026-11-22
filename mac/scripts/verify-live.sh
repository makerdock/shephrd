#!/usr/bin/env bash
# Checks the Mac app against the live server:
#   1. the server answers on $SHEPHRD_URL (default http://127.0.0.1:4848/api),
#   2. builds build/Shephrd.app,
#   3. runs `Shephrd --self-check` (decodes /state, every agent's /content, /workers, /audit and a few seconds of
#      /events; prints a JSON summary; exit 1 on any decode failure or missing agent),
#   4. launches the app live, waits, screenshots its window to build/verify/<timestamp>.png, and quits it,
#   5. prints the server audit summary.
# Extra args go to the launched app, e.g. `scripts/verify-live.sh --workspace capacitr-app --tab 1`.
set -uo pipefail
cd "$(dirname "$0")/.."

API="${SHEPHRD_URL:-http://127.0.0.1:4848/api}"
OUT=build/verify
mkdir -p "$OUT"
STAMP="$(date +%Y%m%d-%H%M%S)"

echo "== server: $API"
if ! curl -fsS -m 5 "$API/state" -o /dev/null; then
  echo "Server offline. Start it with 'npm run dev' in the repo root." >&2
  exit 2
fi

echo "== build"
./scripts/bundle.sh >/dev/null || { echo "build failed" >&2; exit 2; }
BIN=build/Shephrd.app/Contents/MacOS/Shephrd

echo "== self-check"
"$BIN" --self-check --listen "${LISTEN:-6}" | tee "$OUT/$STAMP-self-check.json"
CHECK=${PIPESTATUS[0]}

echo "== launch (live) and screenshot"
pkill -x Shephrd 2>/dev/null || true
"$BIN" "$@" >"$OUT/$STAMP-app.log" 2>&1 &
APP_PID=$!
sleep "${WAIT:-6}"
# The window id of the app's main (largest) window.
WIN=$(swift - <<'SWIFT' 2>/dev/null
import CoreGraphics
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
let ws = list.filter { ($0[kCGWindowOwnerName as String] as? String) == "Shephrd" && ($0[kCGWindowLayer as String] as? Int) == 0 }
let h: ([String: Any]) -> Double = { (($0[kCGWindowBounds as String] as? [String: Any])?["Height"] as? Double) ?? 0 }
if let best = ws.max(by: { h($0) < h($1) }) { print(best[kCGWindowNumber as String]!) }
SWIFT
)
if [ -n "$WIN" ]; then
  screencapture -x -o -l "$WIN" "$OUT/$STAMP.png" && echo "screenshot: $OUT/$STAMP.png"
else
  echo "no window found to screenshot" >&2
fi
kill "$APP_PID" 2>/dev/null || true
if grep -q "decode failure" "$OUT/$STAMP-app.log"; then
  echo "== decode failures logged by the app:"
  grep "decode failure" "$OUT/$STAMP-app.log"
  CHECK=1
fi

echo "== audit"
curl -fsS -m 5 "$API/audit" | python3 -c '
import json, sys
a = json.load(sys.stdin)
print("ok:", a.get("ok"), "| herdr:", a.get("herdr"), "| shown:", a.get("shown"))
for m in a.get("missing", []): print("  missing:", m)
for n in a.get("notes", []): print("  note:", n)
' || echo "audit unavailable"

exit "$CHECK"
