#!/usr/bin/env bash
# Rebuilds the design canvas page, ../../Sources/Shephrd/Resources/Canvas/ (index.html + canvas.js + licence), from the pinned
# versions in package.json / package-lock.json. The output is committed: `swift build` on the Mac never runs npm, and the
# page never loads anything from the network (the WKWebView only reads this folder).
set -euo pipefail
cd "$(dirname "$0")"
npm ci --no-audit --no-fund
node build.mjs
