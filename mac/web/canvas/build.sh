#!/usr/bin/env bash
# Rebuilds the design canvas page, ../../Sources/Shephrd/Resources/Canvas/, from the versions pinned in package.json /
# package-lock.json. The output is committed: `swift build` on the Mac never runs npm, and the page never loads anything from
# the network (the host serves that folder same-origin; .wasm as application/wasm, hashed names with long-lived caching).
set -euo pipefail
cd "$(dirname "$0")"
npm ci --no-audit --no-fund
node build.mjs
