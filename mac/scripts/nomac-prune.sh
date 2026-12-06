#!/usr/bin/env bash
# Run ON the Mac, from the project folder, after `nomac sync`: delete every file under mac/ and mobile/ that is not in
# .nomac-manifest (the list of files this worktree has, written by nomac-run.sh). `nomac sync` never removes a file that
# an earlier Session's branch left in the shared folder (that is how HangStressTests and Release.swift got compiled into
# another branch's build), so the tree is made exactly the worktree's before anything builds. Build caches are kept.
set -euo pipefail
manifest=${NOMAC_MANIFEST:-.nomac-manifest}
[ -s "$manifest" ] || { echo "nomac-prune: $manifest is missing or empty, refusing to prune" >&2; exit 2; }
n=0
while IFS= read -r f; do
  if ! grep -Fxq -- "$f" "$manifest"; then
    echo "nomac-prune: removing stale $f" >&2
    rm -f -- "$f"
    n=$((n + 1))
  fi
done < <(find mac mobile \( -name .build -o -name build -o -name .swiftpm -o -name DerivedData -o -name '*.xcodeproj' \) -prune -o -type f -print 2>/dev/null)
echo "nomac-prune: $n stale file(s) removed" >&2
