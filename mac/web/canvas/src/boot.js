// The lazily loaded half of the page: OpenPencil's renderer (CanvasKit wasm), layout (taffy wasm) and the editor. main.js
// `import()`s this the first time the canvas needs to draw, so nothing here (and no .wasm) loads before that.
import { stage } from './stage.js';
import { Engine } from './engine.js';
import { Editor } from './editor.js';

export async function boot(canvas, ui, host) {
  stage('boot: start');
  const engine = await Engine.create(canvas);
  stage('boot: engine created');
  const editor = new Editor(canvas, ui, host, engine);
  stage('boot: editor created');
  return editor;
}
