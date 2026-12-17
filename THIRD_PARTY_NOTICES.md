# Third-party notices

Shephrd itself is MIT-licensed (see `LICENSE`). It vendors the following code.

## Agentation

- Files: `server/src/public-host/assets/agentation.js`
- License: PolyForm Shield License 1.0.0, Copyright (c) 2026 Benji Taylor
- Full text: `server/src/public-host/assets/agentation.LICENSE`

PolyForm Shield forbids using the software to provide a product that competes
with Agentation's own. Check it before you redistribute that file.

## React and React DOM 18.3.1

- Files: bundled inside `server/src/public-host/assets/agentation.js`
- License: MIT, Copyright (c) Meta Platforms, Inc. and affiliates
- Full text: `server/src/public-host/assets/react.LICENSE`

## OpenPencil, CanvasKit (Skia), taffy, HarfBuzz, Inter (the design canvas page)

- Files: bundled, built from npm packages pinned in `mac/web/canvas/package-lock.json`, into `mac/Sources/Shephrd/Resources/Canvas/`
  (`canvas.js`, `chunk.*.js`, `canvaskit.*.wasm`, `taffy.*.wasm`, `harfbuzz.*.wasm`, the Inter and metrics fonts). Not loaded by any other page.
- OpenPencil (`@open-pencil/core`, `scene-graph`, `canvaskit`, `taffy`, 0.18.0): MIT, Copyright (c) 2026 Danila Poyarkov and OpenPencil
  contributors (https://github.com/open-pencil/open-pencil). Full text: `mac/web/canvas/LICENSE.OpenPencil.md` (shipped as `Resources/Canvas/OpenPencil.LICENSE.md`).
- CanvasKit / Skia (`canvaskit.*.wasm`): BSD-3-Clause, Copyright 2011 Google Inc., and the licences of the code Skia bundles (FreeType, HarfBuzz,
  ICU, libpng, libjpeg-turbo, libwebp, zlib…). The package's own list: `mac/web/canvas/node_modules/@open-pencil/canvaskit/dist/THIRD-PARTY-NOTICES.md` after `npm ci`.
- taffy (`taffy.*.wasm`): MIT, Copyright (c) 2018 Dioxus Labs.
- HarfBuzz (`harfbuzz.*.wasm`, via `harfbuzzjs`): MIT, Copyright Behdad Esfahbod and the HarfBuzz authors.
- Inter (`InterVariable`, `Inter-SemiBold`): SIL Open Font License 1.1, Copyright The Inter Project Authors. OpenPencil Emoji Metrics: SIL OFL 1.1.
- JS dependencies bundled with OpenPencil (`culori`, `image-size`, `svgpath`, `valibot`, `bidi-js`, `es-toolkit`, `shaders`, …) are MIT/ISC/BSD-style; list: `mac/Sources/Shephrd/Resources/Canvas/LICENSES-runtime.md`.
