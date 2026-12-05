#!/usr/bin/env bash
# Cuts a Mac app release: checks that VERSION says the same, then tags the commit and pushes the tag. The tag starts
# .github/workflows/mac-release.yml, which builds, signs, and publishes the GitHub Release the app updates from.
#
#   scripts/release.sh v0.2.0
#
# Run it from main, clean and up to date. Bump VERSION in a PR first.
set -euo pipefail
cd "$(dirname "$0")/.."

TAG="${1:-}"
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: scripts/release.sh vMAJOR.MINOR.PATCH" >&2; exit 1; }
[ "$(tr -d '[:space:]' < VERSION)" = "${TAG#v}" ] || { echo "VERSION says $(tr -d '[:space:]' < VERSION), not ${TAG#v}: change it in a PR first." >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "Run this from main." >&2; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "The working tree has uncommitted changes." >&2; exit 1; }
git fetch --quiet origin main --tags
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "main isn't at origin/main: pull (or push) first." >&2; exit 1; }
! git rev-parse -q --verify "refs/tags/$TAG" >/dev/null || { echo "$TAG already exists." >&2; exit 1; }

git tag -a "$TAG" -m "Shephrd $TAG"
git push origin "$TAG"
echo "Pushed $TAG. Watch the build: gh run watch -R makerdock/shephrd, then gh release view $TAG -R makerdock/shephrd"
