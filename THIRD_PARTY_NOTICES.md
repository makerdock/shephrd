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

## OpenPencil (design reference)

- Files: none vendored. `mac/web/canvas/` and `mac/Sources/Shephrd/Resources/Canvas/` are an independent Canvas2D engine whose scene model (typed node tree, auto-layout mode/gap/padding/alignment, clipping frames) follows OpenPencil's; no OpenPencil source is copied. The notice is kept because the design derives from it.
- License: MIT, Copyright (c) 2026 Danila Poyarkov and OpenPencil contributors (https://github.com/open-pencil/open-pencil)
- Full text: `mac/web/canvas/LICENSE.OpenPencil.md` (shipped as `Resources/Canvas/OpenPencil.LICENSE.md`)
