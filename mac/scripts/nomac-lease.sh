#!/usr/bin/env bash
# Run ON the Mac (nomac-run.sh pipes it in: `nomac exec -- bash -s -- acquire KEY WS-PREFIX < nomac-lease.sh`). It is the lease
# book for the one shared NoMac Mac: a Session holds a lease while it uses the Mac, and the Mac is stopped only when the last
# live lease is released. The book lives on the Mac (`~/.shephrd-nomac`, deleted when the Mac stops, which is when every lease
# is void anyway), under a `mkdir` lock, so two Sessions on two boxes never race and no server round trip is needed.
#   acquire KEY [WS-PREFIX]  take or renew KEY's lease: prints `leased N`; exit 75 + `closing` while a release just decided to stop
#                            the Mac. With WS-PREFIX it also touches `~/drive/src/WS-PREFIX<KEY>` (its last use). It deletes nothing:
#                            old workspaces are pruned by nomac-disk.sh, which looks at every staged folder, whatever its prefix.
#   renew KEY                keep KEY's lease alive (a running command does this; it is also just a `touch` of the lease file)
#   release KEY              drop it: prints `held N` (others still hold the Mac) or `stop` (nobody does: the caller runs
#                            `nomac stop`; later acquires get `closing` until the Mac is gone)
#   list                     the live leases, `KEY AGE-SECONDS`
# A lease nobody renewed for NOMAC_LEASE_TTL_MIN (15) minutes is dead (a crashed Session) and counts for nothing.
set -uo pipefail
root=${NOMAC_LEASE_DIR:-$HOME/.shephrd-nomac}
ttl=${NOMAC_LEASE_TTL_MIN:-15}
cmd=${1:-} key=${2:-} prefix=${3:-}
case "$cmd" in acquire|renew|release) [[ "$key" =~ ^[A-Za-z0-9._-]{1,80}$ ]] || { echo "nomac-lease: bad key '$key'" >&2; exit 64; } ;; list) ;; *) echo "usage: nomac-lease.sh acquire|renew|release KEY [WS-PREFIX] | list" >&2; exit 64 ;; esac
leases="$root/leases"
mkdir -p "$leases"
lock="$root/lock"
n=0
until mkdir "$lock" 2>/dev/null; do
  # A lock older than a minute belongs to a killed process.
  if [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rmdir "$lock" 2>/dev/null; continue; fi
  n=$((n + 1)); [ "$n" -gt 200 ] && { echo "nomac-lease: lock busy" >&2; exit 1; }
  sleep 0.1
done
trap 'rmdir "$lock" 2>/dev/null' EXIT
find "$leases" -type f -mmin +"$ttl" -delete 2>/dev/null
live() { find "$leases" -type f -mmin -"$ttl" ! -name "${1:-}" 2>/dev/null | wc -l | tr -d ' '; }
case "$cmd" in
  acquire)
    if [ -n "$(find "$root/closing" -maxdepth 0 -mmin -2 2>/dev/null)" ]; then echo closing; exit 75; fi
    rm -f "$root/closing"
    date -u +%FT%TZ > "$leases/$key"
    if [ -n "$prefix" ] && [ -d "$HOME/drive/src" ]; then
      # Also `<folder>-<12 hex>`: NoMac's name for it when another local folder claimed the plain one first.
      h='[0-9a-f]'; h=$h$h$h$h
      for d in "$HOME/drive/src/$prefix$key" "$HOME/drive/src/$prefix$key"-$h$h$h; do [ -d "$d" ] && touch "$d"; done
    fi
    echo "leased $(live)" ;;
  renew) date -u +%FT%TZ > "$leases/$key" ;;
  release)
    rm -f "$leases/$key"
    others=$(live)
    if [ "$others" = 0 ]; then touch "$root/closing"; echo stop; else echo "held $others"; fi ;;
  list)
    now=$(date +%s)
    for f in $(find "$leases" -type f -mmin -"$ttl" 2>/dev/null); do
      m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"); echo "$(basename "$f") $((now - m))"
    done ;;
esac
