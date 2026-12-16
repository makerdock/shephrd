#!/usr/bin/env bash
# Prints the repo's name, the `<repo>` of the Mac's `~/drive/src/<repo>-<key>` folders. Run from any worktree: every worktree of
# one repo prints the same name (a worktree's own folder name is NOT the repo: feat-x-7e00, wt-1, int-2), so folders staged by
# different worktrees share one prefix. Order: $NOMAC_REPO_NAME; origin's URL (`.../shephrd.git`, `git@h:o/shephrd`);
# the main checkout's folder (git-common-dir, for a repo with no origin); this folder's name. Only [A-Za-z0-9._-] survive.
set -uo pipefail
name=${NOMAC_REPO_NAME:-}
if [ -z "$name" ]; then
  url=$(git remote get-url origin 2>/dev/null) || url=""
  url=${url%/}; url=${url%.git}; url=${url%/}
  name=${url##*[/:]}
fi
if [ -z "$name" ]; then
  common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || common=""
  case "$common" in
    */.git) name=$(basename "$(dirname "$common")") ;;
    ?*) name=$(basename "$common"); name=${name%.git} ;;
  esac
fi
[ -n "$name" ] || name=$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")
name=$(printf %s "$name" | tr -c 'A-Za-z0-9._-' '-' | sed 's/^[.-]*//')
[ -n "$name" ] || name=repo
printf '%s\n' "$name"
