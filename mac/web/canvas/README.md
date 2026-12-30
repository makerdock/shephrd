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

## Engine: OpenPencil

The page runs on [OpenPencil](https://github.com/open-pencil/open-pencil) (MIT) 0.18.0, from npm, versions pinned in
`package.json` / `package-lock.json` (nothing is vendored):

| need | OpenPencil piece |
|---|---|
| scene graph, node model, hit-testing (`hitTestDeep`) | `@open-pencil/scene-graph` |
| renderer: Skia (CanvasKit, WebAssembly) on a WebGL surface, text shaping with HarfBuzz, bundled Inter | `@open-pencil/core/canvas`, `@open-pencil/canvaskit` |
| auto-layout | `@open-pencil/core/layout` on `@open-pencil/taffy` (flexbox in WebAssembly) |
| selection PNG / SVG | `core/io/formats/raster` (`headlessRenderNodes`), `core/io/formats/svg` |
| Figma paste (later; reachable, unused) | `@open-pencil/core/clipboard` |

Not used: the editor, inspector, AI, collaboration, plugins, code export, `.fig`/HTML/CSS importers. The build stubs the packages only
those need (`tailwindcss`, `css-tree`, `kiwi`, zstd, `woff2-encoder`, …; see `build.mjs`), about 1.4 MB of JS.

Our code is small: `src/adapter.js` (graph ⇄ CanvasScene, no DOM, reusable from Node), `src/scene.js` (the editor's document on
the graph: edits, layout, history, hit/marquee), `src/engine.js` (renderer glue), `src/editor.js` (tools, gestures), `src/main.js`
(host contract).

### Lazy and cached
`canvas.js` is a 5 KB entry. The renderer, the editor and every `.wasm` load through `import('./boot.js')` the first time the page
has something to draw (the host's `load()`, a paste, or the first pointer/key event), never at script load.
Every runtime file has a **content-hashed name** (`manifest.json` lists them) so the host can serve them with
`Cache-Control: public, max-age=31536000, immutable`: after the first open they come from disk.
Names are referenced only inside the page's own files; no other web view references them.

### Serving (the app side, ticket T3)
Same origin, from this folder. `.wasm` must be `Content-Type: application/wasm` (CanvasKit and taffy use streaming compile; a wrong
type falls back to a slower path and CanvasKit's own check names the problem). CSP for this page:

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'
```
`index.html` carries the same policy in a `<meta>`. `serve.mjs` is a reference implementation of the headers.

## Scene format (schemaVersion 1)

```json
{ "schemaVersion": 1, "version": 12,
  "nodes": [{ "id": "n_a1", "type": "FRAME", "name": "Card", "x": 0, "y": 0, "w": 320, "h": 200, "parentId": null, "props": {} }] }
```

- `type`: `FRAME | TEXT | IMAGE | RECT | VECTOR | GROUP`. **Array order is z-order** (later draws on top) and sibling order; the page writes it
  canonically (parents before children, depth first), so `load(getScene())` is the identity.
  `x`,`y` are relative to the parent (root nodes: the canvas); `w`,`h` ≥ 0. `parentId` null for root nodes.
- `version` is the server's scene version (optional, default 0); the page never changes it.
- `props` is open; unknown keys round-trip untouched. Known keys: `fill`, `stroke`, `strokeWidth`, `radius`, `opacity`,
  `visible` (false hides), `locked` (not selectable), FRAME `clip` (false: no clipping), TEXT `text fontSize fontWeight color align lineHeight autoW`
  (`autoW`: width follows the text, else it wraps at `w`), IMAGE `src` (a `data:image/png|jpeg|gif|webp;base64,…` URL; pasted SVG is rasterised to PNG) `fit` (`cover|contain|fill`),
  VECTOR `d` (SVG path) `viewBox` `[w,h]`.
- Colours are `#RGB`, `#RRGGBB` or `#RRGGBBAA`; anything else is ignored for drawing and kept in `props`.
- **OpenPencil mapping** (`src/adapter.js`): `props` stays the source of truth and is stored verbatim beside the graph; OpenPencil's own fields
  (fills, strokes, `layoutMode`, `itemSpacing`, `textAutoResize`, vector network, image fills …) are *derived* from it by `nativeFields`,
  so nothing OpenPencil-specific needs to be persisted and unknown keys survive. Geometry (x, y, w, h) lives in the graph (layout rewrites it).
  `props` objects are treated as immutable (an edit replaces them), which lets history share nodes.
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
| `load(sceneJson, version?, {figma?})` | JSON string or object. Returns `true`/`false` (on `false` an `error` is posted and the canvas is untouched). Replaces the scene and history, drops an unsent save, keeps the view after the first load (the first load fits the content). `version` (else the scene's `version`) becomes the `baseVersion` of later saves. |
| `saved(version)` | The host stored the last `save`; later saves carry `baseVersion = version`. (Not in the original brief: without it a second save would reuse a stale base.) |
| `paste({html?, svg?, png?})` | `png` (base64 or data URL) wins over `svg` (markup) over `html` (its text). Adds the node at the viewport centre, selects it. Resolves to whether something was added. |
| `setTheme('light'|'dark')` | |
| `getSelectionSvg()` | SVG string of the selection (relative to its bounds), or `null`. Hostile colours and non-data image URLs are dropped. |
| `getSelectionPng()` | `Promise<string|null>`: base64 PNG (no prefix) of the selection at 2x, longest side ≤ 4096. |
| `reveal(id)` | `Promise<boolean>`: selects the node and brings it into view (zoom ≤ 100%). `false` for an unknown id; the selection is left alone. |
| `provideAsset(hash, base64)` | `Promise<boolean>`: the image for a Figma node that named it (`props.assetHash`), after the page's `assets` request. Refused (`false`) for a hash that is not 64 lowercase hex, bytes that are not PNG/JPEG/GIF/WebP, or over 20 MB. |
| `getScene()` | The current wire object (dev/tests). |

Page → Swift (`webkit.messageHandlers.canvas.postMessage`), always one of:

```
{type:'ready', schemaVersion:1}                              once, after window.shephrdCanvas exists
{type:'save', baseVersion:Int, scene:{schemaVersion,nodes}}  600 ms after the last edit (and on pagehide / hidden); never from load()
{type:'selection', count:Int, ids:[String]}                  ids capped at 200
{type:'copy', svg:String, png?:String(base64)}               ⌘C / ⌘X in the page; the host puts them on the pasteboard
{type:'error', message:String}                               ≤ 300 chars, at most 5 per page life
{type:'assets', hashes:[String]}                           1–50 sha256 hex: Figma images near the viewport not yet delivered (each hash asked once per load)
```

Pasting from the system pasteboard on ⌘V reaches the page's own `paste` event (images, SVG, plain text); a host that
intercepts ⌘V can call `paste(...)` instead.

## Figma canvases

A canvas the server imported from Figma (`CanvasSummary.source.kind == 'figma'`; docs/plans/figma-integration) uses the same page:

- **Read-only.** Nodes with `props.figma: true` can be selected, hovered, copied and revealed, but never moved, nudged, edited, reparented or
  deleted (the next Update replaces them, so an edit would silently vanish). The selection label says `· Figma`. A drag of Figma nodes
  saves nothing.
- **Annotations.** `load(…, {figma: true})` (the canvas has a Figma `source`) makes new nodes local even when the imported page has no node at all. What the user adds on such a canvas (frames, text, images) gets `props.local: true`; an Update keeps those nodes and
  draws them above Figma's. A local node can sit inside a Figma frame.
- **Images by hash.** Figma images are IMAGE nodes with `props.assetHash` (sha256) and no `src`. The page draws a pale placeholder, asks the
  host for the hashes near the viewport (`assets` message, ≤ 50 at a time, 120 ms after the view settles) and draws each image when
  `provideAsset` answers. Bytes never enter the scene, so a save stays small. Only what is near the viewport is requested.
- **Caps.** The page accepts 20,000 nodes; the Mac bridge switches `CanvasMessage.Caps` from 5,000 nodes / 5 MB to 20,000 / 20 MB for a canvas with a Figma source.
- **Hand tool** (H): a plain drag pans. The comment tool arrives with comments (F9).

## Interaction

Pan: space+drag, middle/right drag, two-finger scroll. Zoom (2%–6400%, anchored to the cursor): pinch (ctrl-wheel, or WebKit
`gesture*` events, or two touches), ⌘-scroll, ⌘+ / ⌘−, ⌘0 = 100%, ⇧1 = fit all, ⇧2 = fit selection. Select: click, shift-click,
marquee, ⌘A, Esc. Move: drag (shift locks an axis; a non-frame node dropped over another frame moves into it, outside
every frame to the top level), arrows nudge 1 px (⇧ 10 px), merged into one undo step. Tools: V select, F frame (drag, or click for
240×160), T text (click, or drag a fixed-width box; Esc/⌘↩ ends, double-click or ↩ edits), H hand (a drag pans), I image (file picker; files
can also be dropped or pasted; rasters over 2048 px are scaled down). ⌫ delete, ⌘Z / ⇧⌘Z undo/redo (200 steps).

## Size and timing (Linux Chromium, software GL; `npm run perf`)

| | raw | gzip |
|---|---|---|
| JS (entry 5 KB + lazy chunks) | 2.3 MB | 0.56 MB |
| `canvaskit-<hash>.wasm` (Skia) | 9.5 MB | 3.6 MB |
| `harfbuzz-<hash>.wasm` + `taffy-<hash>.wasm` | 0.67 MB | 0.26 MB |
| fonts (Inter ×2, emoji metrics) | 1.4 MB | 0.62 MB |
| **total** | **13.9 MB** | **5.1 MB** |

That is far above the 3 MB the page was first budgeted: the Skia WebAssembly build alone is 9.5 MB. The cost is paid once: files are
content-hashed and immutable, and nothing loads until the canvas first draws. Measured on localhost (no network latency), headless
Chromium with software GL, page navigation to the first drawn frame: **first open ≈ 0.75 s, reopen with a warm disk cache ≈ 0.38 s,
zero requests for the hashed files on reopen**. A real WKWebView over the `shephrd-canvas://` scheme is owed (see the PR).


## Edit ops (Figma-like M1, behind the server's `SHEPHRD_CANVAS_SCHEMA_V2`)

With `load(scene, version, { ops: true })` the page stops posting `save` and sends edits as the shared canvas ops
(`packages/shared/src/canvas-ops.ts`). The page cannot reach the server (CSP), so the host relays two messages and answers each:

| page → host | host → page |
|---|---|
| `{type:'ops', id, baseVersion, ops}` = `POST …/canvases/:cid/ops` | `shephrdCanvas.opsResult(id, status, body)` with the HTTP status (0 = unreachable) and JSON body (`{canvas, inverse}`, `{error, currentVersion?}`) |
| `{type:'refetch', id}` = `GET …/canvases/:cid` | the same, body = the `Canvas` |

Edits within 250 ms go as one batch (one undo step). The inverse the server returns is the undo step; its inverse is the redo step. ⌘Z / ⇧⌘Z
and the toolbar buttons use that stack (they are disabled when it is empty). **409**: the page refetches, retries the same ops on the new
version (up to 3 times) and then shows the merged scene. **400**: the server's scene is reloaded, nothing is recorded, a note says why
(an undo that no longer fits is dropped). **404** (ops off on the server): the page falls back to `save`. Unreachable: the edit stays pending and
the note is a retry button. Without `{ops: true}` nothing changes. `npm test` covers the client; `npm run e2e:ops` drives the page in a browser
against `standin-ops.mjs` (the real `applyCanvasOps` behind the server's compare-and-swap).

Edits made while a request is in flight (an undo, a redo, a 409 retry) are kept: the page's list before and after is diffed, the result of the
request is loaded, the edit is re-applied on top and sent next; if a node it names is gone, a note says so. A batch over 500 ops goes in
chunks; when a later chunk fails, the chunks that landed keep an undo step (and the rest stays pending after a network failure). The save
path keeps every v2 field: a v2 scene is written back as v2 with its `pages`, `styles` and `variables` (the codec carries them as `extra`), flag on or off.
**Known limit:** undo/redo reloads the whole scene, so on a 5,000-node canvas it costs one ~180 ms main-thread task (a drag is ~80 ms). An incremental patch of the graph would fix it and is not part of this change.
