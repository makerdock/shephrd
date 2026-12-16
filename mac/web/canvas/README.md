# Design canvas page

The page behind the Mac app's per-Workspace design canvas: one `index.html` + `canvas.js` that a `WKWebView` loads from
`mac/Sources/Shephrd/Resources/Canvas/` (built output, committed; the Mac build never runs npm). The page loads nothing
from the network and runs under `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:`.

```
npm run dev     # http://localhost:4950 (PORT=…): live rebuild + a stand-in host (dev-host.js). ?empty=1  ?stress=1000  ?theme=dark
npm test        # node --test: codec, auto-layout, hit-testing, edits/undo, text wrapping, SVG export
npm run e2e     # Playwright (system Chromium, headless): every tool, pan/zoom, save, copy, break-ui. Rewrites screenshots/
./build.sh      # npm ci + node build.mjs → ../../Sources/Shephrd/Resources/Canvas/ (commit the output)
```

## Engine: why not OpenPencil's code

OpenPencil (MIT, github.com/open-pencil/open-pencil, `packages/core` 0.19.0-beta.1) was checked first. Its core is ~154k lines
(`packages/scene-graph` alone ~69k incl. tests) with ~25 runtime deps, renders with **CanvasKit (Skia compiled to WASM)** and lays
out with a **taffy WASM** build. WebAssembly cannot compile under the required CSP (it needs `'wasm-unsafe-eval'`), and the
Skia WASM alone is several MB, so it cannot meet the 3 MB budget either. The page is therefore a small purpose-built Canvas2D
engine (~2k lines, no runtime dependencies) that follows OpenPencil's scene model (typed nodes in a parent tree, auto-layout
as mode/gap/padding/primary/counter alignment, frames that clip) without vendoring its code.

## Scene format (schemaVersion 1)

```json
{ "schemaVersion": 1, "version": 12,
  "nodes": [{ "id": "n_a1", "type": "FRAME", "name": "Card", "x": 0, "y": 0, "w": 320, "h": 200, "parentId": null, "props": {} }] }
```

- `type`: `FRAME | TEXT | IMAGE | RECT | VECTOR | GROUP`. **Array order is z-order** (later draws on top) and sibling order.
  `x`,`y` are relative to the parent (root nodes: the canvas); `w`,`h` ≥ 0. `parentId` null for root nodes.
- `version` is the server's scene version (optional, default 0); the page never changes it.
- `props` is open; unknown keys round-trip untouched. Known keys: `fill`, `stroke`, `strokeWidth`, `radius`, `opacity`,
  `visible` (false hides), `locked` (not selectable), FRAME `clip` (false: no clipping), TEXT `text fontSize fontWeight color align lineHeight autoW`
  (`autoW`: width follows the text, else it wraps at `w`), IMAGE `src` (a `data:image/…` URL) `fit` (`cover|contain|fill`),
  VECTOR `d` (SVG path) `viewBox` `[w,h]`.
- **Auto-layout**: FRAME `props.layout = { mode: "HORIZONTAL"|"VERTICAL", gap, padding (n or [t,r,b,l]), primary: START|CENTER|END|SPACE_BETWEEN, counter: START|CENTER|END|STRETCH, hugW, hugH }`;
  a child's `props.grow` takes a share of free space, `props.absolute` opts it out. The page writes the laid-out x/y/w/h
  into the nodes, so the scene it saves is the laid-out one and re-loading it is the identity. A child of an auto-layout
  frame cannot be dragged (the layout owns it).
- Invalid scenes (bad schemaVersion, unknown type, duplicate id, non-finite number) are rejected whole with an `error` message; an
  orphaned `parentId` or a cycle is repaired to a root node.

## Host contract

Swift → page (`window.shephrdCanvas`):

| call | |
|---|---|
| `load(sceneJson, version?)` | JSON string or object. Returns `true`/`false` (on `false` an `error` is posted and the canvas is untouched). Replaces the scene and history, drops an unsent save, keeps the view after the first load (the first load fits the content). `version` (else the scene's `version`) becomes the `baseVersion` of later saves. |
| `saved(version)` | The host stored the last `save`; later saves carry `baseVersion = version`. (Not in the original brief: without it a second save would reuse a stale base.) |
| `paste({html?, svg?, png?})` | `png` (base64 or data URL) wins over `svg` (markup) over `html` (its text). Adds the node at the viewport centre, selects it. Resolves to whether something was added. |
| `setTheme('light'|'dark')` | |
| `getSelectionSvg()` | SVG string of the selection (relative to its bounds), or `null`. Hostile colours and non-data image URLs are dropped. |
| `getSelectionPng()` | `Promise<string|null>`: base64 PNG (no prefix) of the selection at 2x, longest side ≤ 4096. |
| `getScene()` | The current wire object (dev/tests). |

Page → Swift (`webkit.messageHandlers.canvas.postMessage`), always one of:

```
{type:'ready', schemaVersion:1}                              once, after window.shephrdCanvas exists
{type:'save', baseVersion:Int, scene:{schemaVersion,nodes}}  600 ms after the last edit (and on pagehide / hidden); never from load()
{type:'selection', count:Int, ids:[String]}                  ids capped at 200
{type:'copy', svg:String, png?:String(base64)}               ⌘C / ⌘X in the page; the host puts them on the pasteboard
{type:'error', message:String}                               ≤ 300 chars, at most 5 per page life
```

Pasting from the system pasteboard on ⌘V reaches the page's own `paste` event (images, SVG, plain text); a host that
intercepts ⌘V can call `paste(...)` instead.

## Interaction

Pan: space+drag, middle/right drag, two-finger scroll. Zoom (2%–6400%, anchored to the cursor): pinch (ctrl-wheel, or WebKit
`gesture*` events, or two touches), ⌘-scroll, ⌘+ / ⌘−, ⌘0 = 100%, ⇧1 = fit all, ⇧2 = fit selection. Select: click, shift-click,
marquee, ⌘A, Esc. Move: drag (shift locks an axis; a non-frame node dropped over another frame moves into it, outside
every frame to the top level), arrows nudge 1 px (⇧ 10 px), merged into one undo step. Tools: V select, F frame (drag, or click for
240×160), T text (click, or drag a fixed-width box; Esc/⌘↩ ends, double-click or ↩ edits), I image (file picker; files
can also be dropped or pasted; rasters over 2048 px are scaled down). ⌫ delete, ⌘Z / ⇧⌘Z undo/redo (200 steps).

## Size

See the PR description for the measured bundle size.
