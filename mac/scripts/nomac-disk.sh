#!/usr/bin/env bash
# Run ON the Mac (nomac-run.sh pipes it in right after taking the lease and before `nomac sync`, so a full drive is fixed before
# the sync needs room: `nomac exec -- env NOMAC_KEY=K NOMAC_PREFIX=P bash -s < nomac-disk.sh`). It keeps the shared ~/drive
# healthy, because every Session stages its own ~/drive/src/<repo>-<key> folder and its `.build` (several GB) outlives the Session.
#   1. Whole workspace folders are dropped when their branch is gone from origin or merged (NOMAC_LIVE, space-separated keys of the
#      open, unmerged branches; no list = this step is skipped), or when untouched for NOMAC_STALE_HOURS (24) with no live lease.
#   2. If free space is still under NOMAC_MIN_FREE_GB (15) or NOMAC_MIN_FREE_PCT (15)%, the `.build` / DerivedData caches of the
#      other workspaces are deleted, least recently used first, until it is above.
#   3. Still under: exit 75 and say so, rather than let `swift build` die with "No space left on device".
# Candidates are EVERY staged folder under ~/drive/src, whatever its prefix (older Sessions staged under their worktree's own
# name: feat-x-7e00-<key>, wt-…): one that holds `.nomac-manifest` (or, for folders staged before the manifest existed,
# `mac/Package.swift`). A folder that is neither (made by hand) is never touched. Oldest first: the later of the folder's and its
# manifest's mtime (every sync rewrites the manifest).
# Never touched: this Session's folder (NOMAC_PREFIX+NOMAC_KEY), and any workspace that may hold a live lease (nomac-lease.sh;
# a lease nobody renewed for NOMAC_LEASE_TTL_MIN (15) minutes is dead). The folder name of an old prefix cannot be split into
# prefix and key, so a folder is "leased" when its name is a live key, or ends in `-<key>` or `-<key>-<12 hex>`; doubt means leased.
# A folder is deleted by renaming it to `.nomac-trash-*` while holding the lease book's lock, right after the lease is checked
# again (so a Session that leases it meanwhile never loses it mid-delete), and then removing that.
# Cheap: `df` first; the deletions run only when needed, over a depth-limited `find`. Prints on stderr each folder removed with
# its size, and one line of what was freed (df before/after).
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
# Does folder name $1 belong to key $2: the key itself, `<anything>-<key>`, or either with NoMac's `-<12 hex>`?
h='[0-9a-f]'; hex12=$h$h$h$h$h$h$h$h$h$h$h$h
named() { case "$1" in "$2"|*-"$2"|"$2"-$hex12|*-"$2"-$hex12) return 0 ;; esac; return 1; }
leased() { # fresh every call: may folder $1 hold a live lease?
  local f
  if [ -e "$leases" ] && [ ! -r "$leases" ]; then return 0; fi
  while IFS= read -r f; do named "$1" "${f##*/}" && return 0; done < <(find "$leases" -maxdepth 1 -type f -mmin -"$ttl" 2>/dev/null)
  return 1
}
in_live() { local k; for k in $live; do named "$1" "$k" && return 0; done; return 1; }
staged() { [ -f "$1/.nomac-manifest" ] || [ -f "$1/mac/Package.swift" ]; }
stamp() { local a b; a=$(mtime "$1"); b=$(mtime "$1/.nomac-manifest" 2>/dev/null) || b=0; [ "${b:-0}" -gt "$a" ] && a=$b; echo "$a"; }

# Delete workspace $1 (a path): under the lease book's lock, check the lease once more and rename it out of the way; then remove.
lock="${leases%/leases}/lock"
trash_n=0
mkdir -p "${lock%/lock}" 2>/dev/null
drop() {
  local d=$1 n=${1##*/} t kb tries=0
  kb=$(du -sk "$d" 2>/dev/null | awk '{print $1}')
  until mkdir "$lock" 2>/dev/null; do
    [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ] && { rmdir "$lock" 2>/dev/null; continue; }
    tries=$((tries + 1)); [ "$tries" -gt 100 ] && return 1
    sleep 0.1
  done
  trash_n=$((trash_n + 1)); t="$src/.nomac-trash-$$-$trash_n"
  if leased "$n" || [ "$n" = "$cur" ] || ! mv "$d" "$t" 2>/dev/null; then rmdir "$lock" 2>/dev/null; return 1; fi
  rmdir "$lock" 2>/dev/null
  rm -rf "$t"
  echo "nomac-disk: removed $n ($(gb "${kb:-0}") GB, idle $((($(date +%s) - ${2:-$(date +%s)}) / 3600)) h)" >&2
}
rm -rf "$src"/.nomac-trash-* 2>/dev/null

before=$(free_kb)
dropped=0 caches=0
# Candidates: every other staged workspace without a live lease, least recently used first.
cands=()
while IFS= read -r line; do cands+=("${line#* }"); done < <(
  for d in "$src"/*/; do
    d=${d%/}; [ -d "$d" ] && [ ! -L "$d" ] || continue
    n=${d##*/}; [ "$n" = "$cur" ] && continue
    staged "$d" || continue
    leased "$n" && continue
    echo "$(stamp "$d") $d"
  done | sort -n)

kept=()
for d in "${cands[@]+"${cands[@]}"}"; do
  n=${d##*/} last=$(stamp "$d")
  # A branch gone from origin may just be unpushed yet, so that rule also waits NOMAC_GONE_IDLE_MIN (60) minutes of idleness.
  now=$(date +%s)
  if { [ -n "$live" ] && ! in_live "$n" && [ $((now - last)) -gt $((${NOMAC_GONE_IDLE_MIN:-60} * 60)) ]; } \
    || [ $((now - last)) -gt $((stale_h * 3600)) ]; then
    if drop "$d" "$last"; then dropped=$((dropped + 1)); else kept+=("$d"); fi
  else
    kept+=("$d")
  fi
done

if low; then
  for d in "${kept[@]+"${kept[@]}"}"; do
    low || break
    leased "${d##*/}" && continue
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
