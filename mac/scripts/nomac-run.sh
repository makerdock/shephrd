#!/usr/bin/env bash
# The one way to run something on the NoMac Mac from a clean tree. Run it from the worktree, with a Mac already started
# (`nomac status` / `nomac start --max-duration 900 --max-cost 0.5`, docs/nomac.md):
#   mac/scripts/nomac-run.sh "cd mac && swift test --filter SideChatMountTests"
# It uploads the worktree with `nomac sync . --overwrite --delete` (--overwrite: a file edited on the shared Mac by an earlier
# Session is replaced, not skipped), then prunes what the worktree doesn't have (nomac-prune.sh), then runs the command.
#
# Files the command makes (snapshot PNGs, logs, xcresult) go in the out dir, `nomac-out/` in the project folder (also in
# $NOMAC_OUT on the Mac; `--out DIR` picks another one, relative to the project folder). The helper pulls it back to the same
# path here AFTER the command, whether the command passed or failed, and only then stops the Mac when given `--stop`.
# Never `nomac stop` and start another Mac just to fetch files: they are deleted when the Mac stops.
#   mac/scripts/nomac-run.sh --stop "cd mac && swift test --filter SnapshotTests"   # then look in ./nomac-out
# The exit code is the command's (a failed pull only warns).

set -uo pipefail
out=nomac-out stop=0
while [ $# -gt 1 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --stop) stop=1; shift ;;
    *) break ;;
  esac
done
[ $# -eq 1 ] || { echo "usage: nomac-run.sh [--out DIR] [--stop] '<command to run on the Mac from the project folder>'" >&2; exit 64; }
case "$out" in /*|*..*|'') echo "nomac-run: --out must be a relative path inside the project folder" >&2; exit 64 ;; esac
cd "$(git rev-parse --show-toplevel)" || exit 1
git ls-files --cached --others --exclude-standard | grep -v '^\.nomac-manifest$' > .nomac-manifest
nomac sync . --overwrite --delete || exit $?
# A fresh, empty out dir, so a pull holds only this run's files.
nomac exec --wait 600 -- bash -c "export NOMAC_OUT='$out'; rm -rf '$out' && mkdir -p '$out' && bash mac/scripts/nomac-prune.sh && $1"
code=$?
# Always pull, even when the command failed, and before any stop.
if nomac pull "./$out"; then
  echo "nomac-run: pulled $out/ from the Mac to $PWD/$out/" >&2
else
  echo "nomac-run: WARNING: could not pull $out/ from the Mac (it is still there until the Mac stops)" >&2
fi
if [ "$stop" = 1 ]; then nomac stop || echo "nomac-run: WARNING: nomac stop failed, stop it yourself" >&2; fi
exit $code
