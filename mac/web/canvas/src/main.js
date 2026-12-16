// The host contract (see README.md): window.shephrdCanvas for Swift → page calls, webkit.messageHandlers.canvas for page → Swift.
import { parseScene, serializeScene, SceneError, SCHEMA_VERSION } from './codec.js';
import { Editor } from './editor.js';

const SAVE_DEBOUNCE_MS = 600;
const post = (msg) => { try { window.webkit?.messageHandlers?.canvas?.postMessage(msg); } catch { /* no host: the dev page reads window.__canvasLog */ } };
let errorBudget = 5; // a runaway error loop must not flood the host
const postError = (message) => { if (errorBudget-- > 0) post({ type: 'error', message: String(message).slice(0, 300) }); };

const $ = (id) => document.getElementById(id);
let saveTimer = null, baseVersion = 0;

const editor = new Editor($('stage'), {
  editor: $('edit'),
  onView(z, empty) { $('zoom').textContent = Math.round(z * 100) + '%'; $('empty').hidden = !empty; },
  onTool(t) { for (const b of document.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === t)); },
  pickImage() { $('file').click(); },
}, {
  onChange() { $('undo').disabled = !editor.scene.canUndo; $('redo').disabled = !editor.scene.canRedo; scheduleSave(); },
  onSelection(ids) { post({ type: 'selection', count: ids.length, ids: ids.slice(0, 200) }); },
  onCopy(svg, png) { post(png ? { type: 'copy', svg, png } : { type: 'copy', svg }); },
  onError: postError,
});

function save() {
  clearTimeout(saveTimer); saveTimer = null;
  post({ type: 'save', baseVersion, scene: serializeScene(editor.scene.list) });
}
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS); }
// A pending save goes out when the page is hidden or closed.
addEventListener('pagehide', () => { if (saveTimer) save(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) save(); });

window.shephrdCanvas = {
  schemaVersion: SCHEMA_VERSION,
  /** Loads a scene (JSON string or object). `version` (or the scene's own `version`) becomes the baseVersion of later saves. Returns whether it loaded. */
  load(sceneJson, version) {
    try {
      const parsed = parseScene(sceneJson);
      clearTimeout(saveTimer); saveTimer = null; // the host's scene wins over an unsent edit
      baseVersion = typeof version === 'number' ? version : parsed.version;
      editor.load(parsed);
      $('undo').disabled = $('redo').disabled = true;
      return true;
    } catch (e) {
      postError(e instanceof SceneError ? `load: ${e.message}` : `load failed: ${e}`);
      return false;
    }
  },
  /** The host saved the last `save`: later saves build on `version`. */
  saved(version) { if (typeof version === 'number') baseVersion = version; },
  /** Inserts what the pasteboard held: png (base64) wins over svg over html (as text). Resolves to whether something was added. */
  paste(payload) { return editor.paste(payload && typeof payload === 'object' ? payload : {}); },
  setTheme(theme) { const t = theme === 'dark' ? 'dark' : 'light'; editor.theme = t; document.documentElement.dataset.theme = t; editor.redraw(); },
  getSelectionSvg() { return editor.selectionSvg(); },
  /** Resolves to a base64 PNG (no data: prefix) of the selection, or null. */
  getSelectionPng() { return editor.selectionPng(); },
  /** The current scene as a wire object (for the host and tests). */
  getScene() { return serializeScene(editor.scene.list, baseVersion); },
  /** Test and dev seam: the editor itself. */
  _editor: editor,
};

// Toolbar.
for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => { editor.setTool(b.dataset.tool); if (b.dataset.tool === 'image') $('file').click(); });
$('undo').addEventListener('click', () => editor.undo());
$('redo').addEventListener('click', () => editor.redo());
$('zoom').addEventListener('click', () => editor.zoomAt(editor.w / 2, editor.h / 2, 1));
$('fit').addEventListener('click', () => editor.fit());
$('file').addEventListener('change', () => { for (const f of $('file').files) editor.addImageFile(f); $('file').value = ''; editor.setTool('select'); });
$('undo').disabled = $('redo').disabled = true;
editor.setTool('select');

addEventListener('error', (e) => postError(e.message));
addEventListener('unhandledrejection', (e) => postError(e.reason?.message || e.reason));
editor.fit();
post({ type: 'ready', schemaVersion: SCHEMA_VERSION });
