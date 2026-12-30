// The host contract (see README.md): window.shephrdCanvas for Swift → page calls, webkit.messageHandlers.canvas for page → Swift.
// This entry is small: the renderer (and its .wasm files) is loaded by `ensure()` the first time the canvas has something to draw.
import { stage, lastStage } from './stage.js';
import { parseScene, serializeScene, sceneMetaOf, SceneError, SCHEMA_VERSION } from './codec.js';

const SAVE_DEBOUNCE_MS = 600;
const MAX_ASSET_BASE64 = 28 * 1024 * 1024; // a 20 MB image
const isRaster = (b) => (b[0] === 0x89 && b[1] === 0x50) || (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x47 && b[1] === 0x49) || (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57); // PNG, JPEG, GIF, RIFF/WEBP
const post = (msg) => { try { window.webkit?.messageHandlers?.canvas?.postMessage(msg); } catch { /* no host: the dev page reads window.__canvasLog */ } };
let errorBudget = 5; // a runaway error loop must not flood the host
const postError = (message) => { if (errorBudget-- > 0) post({ type: 'error', message: String(message).slice(0, 300) }); };

const $ = (id) => document.getElementById(id);
let saveTimer = null, baseVersion = 0, editor = null, booting = null;
let pending = null;  // the scene the host loaded, until the editor exists (getScene answers with it)
let theme = 'light';
let figma = false;
let sceneMeta = null;  // { schemaVersion, extra } of the loaded scene: saves write a v2 scene back as v2 with its pages, styles and variables
let opsWanted = false; // the host loaded the canvas with { ops: true }: edits go out as ops (README "Edit ops")
let ops = null;        // the OpsClient while that is running

const ui = {
  editor: $('edit'), overlay: $('overlay'),
  onView(z, empty) { $('zoom').textContent = Math.round(z * 100) + '%'; $('empty').hidden = !empty; },
  onTool(t) { for (const b of document.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === t)); },
  pickImage() { $('file').click(); },
};
const host = {
  onChange() {
    if (ops) { ops.edited(); editor.scene.past.length = 0; editor.scene.future.length = 0; return; } // history lives in the ops client
    $('undo').disabled = !editor.scene.canUndo; $('redo').disabled = !editor.scene.canRedo; scheduleSave();
  },
  onSelection(ids) { post({ type: 'selection', count: ids.length, ids: ids.slice(0, 200) }); },
  onCopy(svg, png) { post(png ? { type: 'copy', svg, png } : { type: 'copy', svg }); },
  onError: postError,
  onAssets(hashes) { post({ type: 'assets', hashes }); },
};

/** How long the renderer may take to start before ready()/load() fail with the stage it stopped at (a test can lower it with `window.__bootTimeoutMs`). */
const BOOT_TIMEOUT_MS = 30000;

/** Loads the renderer on first use; resolves to the editor, or rejects (and tells the host) on every failure, including a start that never finishes. */
function ensure() {
  if (!booting) {
    $('empty').firstChild.textContent = 'Starting the canvas…';
    stage('main: ensure');
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the renderer did not start within ${(window.__bootTimeoutMs || BOOT_TIMEOUT_MS) / 1000}s (stopped after: ${lastStage()})`)), window.__bootTimeoutMs || BOOT_TIMEOUT_MS);
    });
    const start = import('./boot.js').then(({ boot }) => { stage('main: boot.js imported'); return boot($('stage'), ui, host); }).then((e) => {
      editor = e;
      if (theme !== 'light') editor.setTheme(theme);
      bindToolbar();
      if (pending) { editor.load(pending, { figma }); pending = null; startOps(baseVersion).catch(postError); } else editor.fit();
      $('empty').firstChild.textContent = 'Empty canvas';
      window.shephrdCanvas._editor = editor;
      stage('main: editor ready');
      return e;
    });
    booting = Promise.race([start, timeout]).finally(() => clearTimeout(timer)).catch((err) => {
      booting = null; // a later load() or ready() tries again
      postError(`renderer failed to start: ${err?.message || err}`);
      $('empty').firstChild.textContent = 'The canvas could not start';
      throw err;
    });
  }
  return booting;
}

// --- edit ops ------------------------------------------------------------------------------------------------------
// The page cannot reach the server (CSP connect-src 'self'): the host relays `ops` and `refetch` and answers with `opsResult`.
const OPS_TIMEOUT_MS = 30000;
const waiting = new Map();
let requestId = 0;
function request(msg) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('the host did not answer')); }, OPS_TIMEOUT_MS);
    waiting.set(id, (r) => { clearTimeout(timer); resolve(r); });
    post({ ...msg, id });
  });
}
const transport = {
  post: (baseVersion, list) => request({ type: 'ops', baseVersion, ops: list }),
  fetch: () => request({ type: 'refetch' }),
};
let noteTimer = null;
/** `retry`: the note is a retry button. `sticky`: it stays until clicked (an edit that was not kept must not vanish on a timer). */
function showNote(text, retry, sticky) {
  const el = $('opsnote');
  clearTimeout(noteTimer);
  el.hidden = !text; el.textContent = text ? String(text).slice(0, 300) : ''; el.title = text ? (sticky ? `${text} (click to dismiss)` : String(text)) : '';
  el.classList.toggle('retry', !!retry || !!sticky);
  el.dataset.sticky = sticky ? '1' : '';
  if (text && !retry && !sticky) noteTimer = setTimeout(() => { el.hidden = true; }, 6000);
}
// The ops client (and the shared op code it carries) loads on first use, so a canvas without ops never fetches it.
async function startOps(version) {
  if (!opsWanted || !editor) return;
  if (ops) return ops.reset(version);
  const committed = editor.scene.list; // what the server has: edits made while the module loads still diff against it
  const { OpsClient } = await import('./ops-client.js');
  if (!opsWanted || !editor || ops) return;
  ops = new OpsClient({
    transport, version, committed,
    getCurrent: () => editor.scene.list,
    onScene: (nodes, v, scene) => { if (scene) sceneMeta = sceneMetaOf(scene); editor.load({ nodes }, { keepView: true, figma }); baseVersion = v; },
    onState: (s) => {
      $('undo').disabled = !s.canUndo; $('redo').disabled = !s.canRedo;
      showNote(s.status === 'rejected' || s.status === 'failed' ? (s.status === 'failed' ? `${s.error} Click to retry.` : s.error) : '', s.status === 'failed', s.lost);
    },
    onDisabled: () => { ops = null; opsWanted = false; host.ops = undefined; editor.scene.past.length = 0; scheduleSave(); }, // the server has ops off: plain saves
  });
  host.ops = { undo: () => ops?.undo(), redo: () => ops?.redo() };
  if (editor.scene.list !== committed) ops.edited();
}
$('opsnote').addEventListener('click', () => { const el = $('opsnote'); if (el.dataset.sticky) { el.hidden = true; el.dataset.sticky = ''; } else if (el.classList.contains('retry')) ops?.flush(); });

function save() {
  clearTimeout(saveTimer); saveTimer = null;
  post({ type: 'save', baseVersion, scene: serializeScene(editor.scene.list, 0, sceneMeta) });
}
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS); }
// A pending save goes out when the page is hidden or closed.
addEventListener('pagehide', () => { if (saveTimer) save(); ops?.flush(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { if (saveTimer) save(); ops?.flush(); } });

window.shephrdCanvas = {
  schemaVersion: SCHEMA_VERSION,
  /** Loads a scene (JSON string or object). `version` (or the scene's own `version`) becomes the baseVersion of later saves. Returns whether it parsed; the draw follows once the renderer is up. */
  load(sceneJson, version, meta) {
    try {
      const parsed = parseScene(sceneJson);
      sceneMeta = { schemaVersion: parsed.schemaVersion, extra: parsed.extra, nodeExtra: parsed.nodeExtra };
      clearTimeout(saveTimer); saveTimer = null; // the host's scene wins over an unsent edit
      baseVersion = typeof version === 'number' ? version : parsed.version;
      figma = !!meta && meta.figma === true; // from the canvas's source: an imported page with no node yet is still a Figma canvas
      opsWanted = !!meta && meta.ops === true;
      if (!opsWanted && ops) { ops = null; host.ops = undefined; }
      if (editor) { editor.load(parsed, { figma }); $('undo').disabled = $('redo').disabled = true; startOps(baseVersion).catch(postError); }
      else { pending = parsed; ensure().catch(() => {}); }
      return true;
    } catch (e) {
      postError(e instanceof SceneError ? `load: ${e.message}` : `load failed: ${e}`);
      return false;
    }
  },
  /** Selects a node and brings it into view. Resolves to whether the node exists (the renderer starts first if it must). */
  async reveal(id) { const e = await ensure(); return e.reveal(id); },
  /** The image bytes (base64) for a Figma image the page asked for with an `assets` message. Resolves to whether a node now shows it. */
  async provideAsset(hash, base64) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || typeof base64 !== 'string' || base64.length > MAX_ASSET_BASE64) return false;
    let bytes;
    try { const bin = atob(base64); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); } catch { return false; }
    if (!isRaster(bytes)) return false; // the page draws PNG, JPEG, GIF and WebP only
    const e = await ensure();
    return e.setAsset(hash, bytes);
  },
  /** The host's answer to an `ops` or `refetch` message: `status` is the server's HTTP status (0: not reachable), `body` its JSON (object or string). */
  opsResult(id, status, body) {
    const done = waiting.get(id);
    if (!done) return false;
    waiting.delete(id);
    try { if (typeof body === 'string') body = JSON.parse(body); } catch { body = null; }
    done({ status: Number.isInteger(status) ? status : 0, body });
    return true;
  },
  /** The host saved the last `save`: later saves build on `version`. */
  saved(version) { if (typeof version === 'number') baseVersion = version; },
  /** Inserts what the pasteboard held: png (base64) wins over svg over html (as text). Resolves to whether something was added. */
  async paste(payload) { const e = await ensure(); return e.paste(payload && typeof payload === 'object' ? payload : {}); },
  setTheme(t) {
    theme = t === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    if (editor) editor.setTheme(theme);
  },
  getSelectionSvg() { return editor ? editor.selectionSvg() : null; },
  /** Resolves to a base64 PNG (no data: prefix) of the selection, or null. */
  getSelectionPng() { return editor ? editor.selectionPng() : Promise.resolve(null); },
  /** The current scene as a wire object (for the host and tests). */
  getScene() { return editor ? serializeScene(editor.scene.list, baseVersion, sceneMeta) : pending ? serializeScene(pending.nodes, baseVersion, sceneMeta) : { schemaVersion: SCHEMA_VERSION, nodes: [] }; },
  /** Resolves once the renderer is running (tests, dev). */
  ready: () => ensure().then(() => true),
  _editor: null,
};

// Toolbar. The renderer starts on the first thing that needs it.
function bindToolbar() {
  for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => { editor.setTool(b.dataset.tool); if (b.dataset.tool === 'image') $('file').click(); });
  $('undo').addEventListener('click', () => editor.undo());
  $('redo').addEventListener('click', () => editor.redo());
  $('zoom').addEventListener('click', () => editor.zoomAt(editor.w / 2, editor.h / 2, 1));
  $('fit').addEventListener('click', () => editor.fit());
  $('file').addEventListener('change', () => { for (const f of $('file').files) editor.addImageFile(f); $('file').value = ''; editor.setTool('select'); });
  editor.setTool('select');
}
$('undo').disabled = $('redo').disabled = true;
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => ensure().catch(() => {}), { once: true, capture: true });

addEventListener('error', (e) => postError(e.message));
addEventListener('unhandledrejection', (e) => postError(e.reason?.message || e.reason));
post({ type: 'ready', schemaVersion: SCHEMA_VERSION });
