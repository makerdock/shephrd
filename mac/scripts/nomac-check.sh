#!/usr/bin/env bash
# Can this machine reach NoMac? One line out, one exit code; run it before writing Swift (nomac-run.sh runs it first):
#   NOMAC_OK <credit line>                      0   CLI on PATH, key present, `nomac whoami` works
#   NOMAC_NO_CLI                                69  the CLI is not installed
#   NOMAC_NO_KEY: <why>                         78  no NOMAC_API_KEY and no ~/.nomac login (why: ~/.shephrd/nomac-status, written at spawn)
#   NOMAC_AUTH_FAILED                           77  the key was rejected or NoMac is unreachable
# Never prints the key or `whoami`'s key-id line: only the `Mac credit:` line is passed on.
export PATH="$HOME/.local/bin:$PATH"
command -v nomac >/dev/null 2>&1 || { echo "NOMAC_NO_CLI"; exit 69; }
if [ -z "${NOMAC_API_KEY:-}" ] && [ ! -s "$HOME/.nomac/credentials.json" ]; then
  why=$(sed -n 's/^missing: //p' "$HOME/.shephrd/nomac-status" 2>/dev/null | head -n 1 | cut -c1-400)
  echo "NOMAC_NO_KEY: ${why:-no NoMac key was attached to this box}"
  exit 78
fi
out=$(nomac whoami 2>/dev/null) || { echo "NOMAC_AUTH_FAILED"; exit 77; }
credit=$(printf '%s\n' "$out" | grep -m1 '^[[:space:]]*Mac credit:' | sed 's/^[[:space:]]*//')
echo "NOMAC_OK ${credit:-}"
