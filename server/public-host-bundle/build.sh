#!/usr/bin/env bash
# Rebuilds ../src/public-host/assets/agentation.js from the pinned versions in package.json (and package-lock.json).
# Not run at server start: the output is committed, so the host never loads code from a CDN or npm at runtime.
set -euo pipefail
cd "$(dirname "$0")"
npm ci --no-audit --no-fund
OUT=../src/public-host/assets/agentation.js
VERSION=$(node -p "require('./node_modules/agentation/package.json').version")
{
  echo "/* Agentation $VERSION (PolyForm Shield 1.0.0, https://github.com/benjitaylor/agentation) bundled with React $(node -p "require('./node_modules/react/package.json').version"). Licence: agentation.LICENSE. Rebuild: server/public-host-bundle/build.sh */"
  npx esbuild entry.jsx --bundle --minify --format=iife --target=es2020 --jsx=automatic --define:process.env.NODE_ENV='"production"' --legal-comments=none
} > "$OUT"
cp node_modules/agentation/LICENSE ../src/public-host/assets/agentation.LICENSE
ls -l "$OUT"
