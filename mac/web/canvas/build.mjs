// Bundles src/main.js into one IIFE (canvas.js) next to index.html in ../../Sources/Shephrd/Resources/Canvas/.
// No dependencies at run time: the page is plain Canvas2D, so there is nothing to tree-shake and nothing to fetch.
import * as esbuild from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';

const out = process.env.CANVAS_OUT || '../../Sources/Shephrd/Resources/Canvas';
mkdirSync(out, { recursive: true });
await esbuild.build({
  entryPoints: ['src/main.js'],
  bundle: true, minify: true, format: 'iife', target: ['safari16'], legalComments: 'none',
  outfile: `${out}/canvas.js`,
  define: { 'process.env.NODE_ENV': '"production"' },
});
const banner = '/* Shephrd design canvas page (own Canvas2D engine, scene model after OpenPencil, MIT). Rebuild: mac/web/canvas/build.sh */\n';
writeFileSync(`${out}/canvas.js`, banner + readFileSync(`${out}/canvas.js`, 'utf8'));
copyFileSync('index.html', `${out}/index.html`);
copyFileSync('LICENSE.OpenPencil.md', `${out}/OpenPencil.LICENSE.md`);
const kb = (f) => (readFileSync(f).length / 1024).toFixed(1) + ' KB';
console.log(`canvas.js ${kb(`${out}/canvas.js`)}, index.html ${kb(`${out}/index.html`)}`);
