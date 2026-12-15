#!/usr/bin/env bash
# Run ON the Mac (nomac-run.sh pipes it in right after taking the lease and before `nomac sync`, so a full drive is fixed before
# the sync needs room: `nomac exec -- env NOMAC_KEY=K NOMAC_PREFIX=P bash -s < nomac-disk.sh`). It keeps the shared ~/drive
# healthy, because every Session stages its own ~/drive/src/<repo>-<key> folder and its `.build` (several GB) outlives the Session.
#   1. Whole workspace folders are dropped when their branch is gone from origin or merged (NOMAC_LIVE, space-separated keys of the
#      open, unmerged branches; no list = this step is skipped), or when untouched for NOMAC_STALE_HOURS (24) with no live lease.
#   2. If free space is still under NOMAC_MIN_FREE_GB (15) or NOMAC_MIN_FREE_PCT (15)%, the `.build` / DerivedData caches of the
#      other workspaces are deleted, least recently used first, until it is above.
#   3. Still under: exit 75 and say so, rather than let `swift build` die with "No space left on device".
# Never touched: this Session's folder (NOMAC_PREFIX+NOMAC_KEY), and any workspace whose key holds a live lease
# (nomac-lease.sh; a lease nobody renewed for NOMAC_LEASE_TTL_MIN (15) minutes is dead). Only `<repo>-*` folders are considered.
# Cheap: `df` first; the deletions run only when needed, over a depth-limited `find`; nothing measures sizes (df before/after).
# Prints one line on stderr: what was freed.
set -uo pipefail
key=${NOMAC_KEY:?NOMAC_KEY missing} prefix=${NOMAC_PREFIX:?NOMAC_PREFIX missing}
src=${NOMAC_SRC:-$HOME/drive/src}
leases=${NOMAC_LEASE_DIR:-$HOME/.shephrd-nomac}/leases
ttl=${NOMAC_LEASE_TTL_MIN:-15} stale_h=${NOMAC_STALE_HOURS:-24}
min_gb=${NOMAC_MIN_FREE_GB:-15} min_pct=${NOMAC_MIN_FREE_PCT:-15}
live=${NOMAC_LIVE:-}
# The folder this runs in is the Session's own, whatever its name: NoMac adds `-<12 hex>` to the name when another local folder
# claimed it first (the same branch staged from another path), and such a folder belongs to the same key.
cur="$prefix$key"
case "${PWD##*/}" in "$cur"-*) [ "$PWD" -ef "$src/${PWD##*/}" ] && cur=${PWD##*/} ;; esac
key_of() { local k=${1##*/}; k=${k#"$prefix"}; [[ "$k" =~ ^(.+)-[0-9a-f]{12}$ ]] && ! has_lease "$k" && ! in_live "$k" && k=${BASH_REMATCH[1]}; echo "$k"; }
[ -d "$src" ] || exit 0
[ -d "$src/$cur" ] && touch "$src/$cur"

df_line() { df -Pk "$src" 2>/dev/null | awk 'NR==2 {print $2, $4}'; }  # TOTAL_KB FREE_KB
free_kb() { df_line | cut -d' ' -f2; }
low() { # under the threshold?
  local t f; read -r t f <<< "$(df_line)"
  [ -n "${f:-}" ] || return 1
  [ "$f" -lt $((min_gb * 1024 * 1024)) ] || [ $((f * 100)) -lt $((t * min_pct)) ]
}
gb() { awk -v k="$1" 'BEGIN {printf "%.1f", k / 1048576}'; }
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"; }
has_lease() { [ -n "$(find "$leases" -maxdepth 1 -type f -name "$1" -mmin -"$ttl" 2>/dev/null)" ]; }
in_live() { case " $live " in *" $1 "*) return 0 ;; esac; return 1; }

before=$(free_kb)
dropped=0 caches=0
# Candidates: other workspaces without a live lease, least recently used first.
cands=()
while IFS= read -r line; do cands+=("${line#* }"); done < <(
  for d in "$src/$prefix"*/; do
    d=${d%/}; [ -d "$d" ] || continue
    n=${d##*/}; [ "$n" = "$cur" ] && continue
    has_lease "$(key_of "$n")" && continue
    echo "$(mtime "$d") $d"
  done | sort -n)

kept=()
for d in "${cands[@]+"${cands[@]}"}"; do
  k=$(key_of "$d")
  # A branch gone from origin may just be unpushed yet, so that rule also waits NOMAC_GONE_IDLE_MIN (60) minutes of idleness.
  if { [ -n "$live" ] && ! in_live "$k" && [ -n "$(find "$d" -maxdepth 0 -mmin +"${NOMAC_GONE_IDLE_MIN:-60}" 2>/dev/null)" ]; } \
    || [ -n "$(find "$d" -maxdepth 0 -mmin +$((stale_h * 60)) 2>/dev/null)" ]; then
    rm -rf "$d"; dropped=$((dropped + 1))
  else
    kept+=("$d")
  fi
done

if low; then
  for d in "${kept[@]+"${kept[@]}"}"; do
    low || break
    while IFS= read -r c; do rm -rf "$c"; caches=$((caches + 1)); done < <(find "$d" -maxdepth 3 -type d \( -name .build -o -name DerivedData \) -prune -print 2>/dev/null)
  done
fi

after=$(free_kb)
freed=$(( ${after:-0} - ${before:-0} )); [ "$freed" -lt 0 ] && freed=0
if [ "$dropped" -gt 0 ] || [ "$caches" -gt 0 ]; then
  echo "nomac-disk: freed $(gb "$freed") GB ($dropped old workspace(s), $caches build cache(s)); $(gb "${after:-0}") GB free" >&2
fi
if low; then
  echo "nomac-disk: only $(gb "${after:-0}") GB free on the Mac's drive (need ${min_gb} GB and ${min_pct}%), and nothing else can be deleted without touching this Session's folder or a live lease. Ask the other Sessions to finish (--done), or delete ~/drive/src by hand." >&2
  exit 75
fi
exit 0
