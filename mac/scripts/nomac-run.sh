#!/usr/bin/env bash
# The one way to run something on the NoMac Mac from a clean tree. Run it from the worktree, with a Mac already started
# (`nomac status` / `nomac start --max-duration 900 --max-cost 0.5`, docs/nomac.md):
#   mac/scripts/nomac-run.sh "cd mac && swift test --filter SideChatMountTests"
# It uploads the worktree with `nomac sync . --overwrite --delete` (--overwrite: a file edited on the shared Mac by an earlier
# Session is replaced, not skipped), then prunes what the worktree doesn't have (nomac-prune.sh), then runs the command.
set -euo pipefail
[ $# -ge 1 ] || { echo "usage: nomac-run.sh '<command to run on the Mac from the project folder>'" >&2; exit 64; }
cd "$(git rev-parse --show-toplevel)"
git ls-files --cached --others --exclude-standard | grep -v '^\.nomac-manifest$' > .nomac-manifest
nomac sync . --overwrite --delete
nomac exec --wait 600 -- bash -c "bash mac/scripts/nomac-prune.sh && $*"
