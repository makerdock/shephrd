// Builds the design canvas page into ../../Sources/Shephrd/Resources/Canvas/ (CANVAS_OUT overrides): index.html, canvas.js
// (a small entry), lazily loaded chunks (the OpenPencil renderer + editor), and the runtime files. Every file except index.html is
// content-hashed as `<name>-<hash>.<ext>` (the Mac host's `CanvasResources.isContentHashed` rule: the hash is 8+ lowercase/uppercase
// alphanumerics with at least one digit), so the host serves them with `Cache-Control: public, max-age=31536000, immutable`:
//   canvas-<hash>.js  chunk-<hash>.js  canvaskit-<hash>.wasm  harfbuzz-<hash>.wasm  taffy-<hash>.wasm  InterVariable-<hash>.ttf  …
// index.html references them by those names (written by this script, never by hand). The page loads nothing from the network.
// `node build.mjs` (production) or `import { build } from './build.mjs'` (dev.mjs: no minify, inline sourcemaps).
import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const nm = (p) => join(here, 'node_modules', p);
const RUNTIME = [ // [logical name the libraries ask for, file]
  ['canvaskit.wasm', nm('@open-pencil/canvaskit/dist/canvaskit.wasm')],
  ['harfbuzz.wasm', nm('harfbuzzjs/dist/harfbuzz.wasm')],
  ['taffy.wasm', nm('@open-pencil/taffy/dist/taffy.wasm')],
  ['InterVariable.ttf', nm('@open-pencil/core/assets/InterVariable.ttf')],
  ['Inter-SemiBold.ttf', nm('@open-pencil/core/assets/Inter-SemiBold.ttf')],
  ['OpenPencilEmojiMetrics-Regular.ttf', nm('@open-pencil/core/assets/OpenPencilEmojiMetrics-Regular.ttf')],
];
/** `a.b.wasm` -> `a.b-<10 hex of sha256>.wasm`; the hash is lengthened until it holds a digit (the host's rule). */
export const hashed = (name, buf) => {
  const hex = createHash('sha256').update(buf).digest('hex');
  let n = 10;
  while (!/\d/.test(hex.slice(0, n))) n++;
  return name.replace(/(\.[a-z0-9]+)$/i, `-${hex.slice(0, n)}$1`).replace(/-(?=.*-)/g, '_'); // only the last dash is the hash's
};

export async function build({ out = process.env.CANVAS_OUT || join(here, '../../Sources/Shephrd/Resources/Canvas'), dev = false, quiet = false } = {}) {
  mkdirSync(out, { recursive: true });
  for (const f of readdirSync(out)) if (!f.startsWith('.')) rmSync(join(out, f), { recursive: true, force: true }); // keeps .gitkeep
  const assets = {};
  for (const [name, file] of RUNTIME) {
    const buf = readFileSync(file);
    assets[name] = hashed(name, buf);
    writeFileSync(join(out, assets[name]), buf);
  }
  // The two libraries that locate their own .wasm with `new URL('x.wasm', import.meta.url)` get the hashed name instead.
  const patch = { name: 'hashed-wasm', setup(b) {
    b.onLoad({ filter: /[\\/]taffy[\\/]dist[\\/]taffy\.js$/ }, (a) => ({ loader: 'js', contents: readFileSync(a.path, 'utf8').replace('new URL("./taffy.wasm", import.meta.url)', `new URL(${JSON.stringify('./' + assets['taffy.wasm'])}, import.meta.url)`) }));
    b.onLoad({ filter: /[\\/]harfbuzzjs[\\/]dist[\\/]harfbuzz\.js$/ }, (a) => ({ loader: 'js', contents: readFileSync(a.path, 'utf8').replace('new URL("harfbuzz.wasm",import.meta.url)', `new URL(${JSON.stringify('./' + assets['harfbuzz.wasm'])},import.meta.url)`) }));
    // Node built-ins (and undici) are dead code in the browser: the libraries are isomorphic and branch on the environment.
    // Importers of other formats (HTML/CSS, .fig, WOFF2 web fonts, Chinese conversion, remote font catalogues) are reachable from the
    // library's index but not from anything the canvas calls; they are left out (about 1.4 MB of JS).
    b.onResolve({ filter: /^(tailwindcss|twirlwind|@hpcc-js\/wasm-zstd|woff2-encoder|unifont|node:.*|module|fs|path|url|fs\/promises|os|crypto|stream|undici)(\/.*)?$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = {}', loader: 'js' }));
  } };
  const res = await esbuild.build({
    entryPoints: { canvas: join(here, 'src/main.js') }, outdir: out, bundle: true, splitting: true, format: 'esm', platform: 'browser',
    target: ['safari16'], minify: !dev, sourcemap: dev ? 'inline' : false, legalComments: 'none', metafile: true, logLevel: quiet ? 'silent' : 'warning',
    chunkNames: 'chunk-1[hash]', entryNames: '[name]-1[hash]', plugins: [patch], // the leading 1 guarantees the digit the host's rule needs
    define: { __ASSETS__: JSON.stringify(assets), 'process.env.NODE_ENV': '"production"' },
  });
  const entry = Object.entries(res.metafile.outputs).find(([, o]) => o.entryPoint && o.entryPoint.endsWith('src/main.js'))[0].split('/').pop();
  writeFileSync(join(out, 'index.html'), readFileSync(join(here, 'index.html'), 'utf8').replace('__INTER__', assets['InterVariable.ttf']).replace('__ENTRY__', entry));
  if (dev) cpSync(join(here, 'dev-host.js'), join(out, 'dev-host.js'));
  for (const [name, src] of [['OpenPencil.LICENSE.md', 'LICENSE.OpenPencil.md'], ['LICENSES_runtime.md', 'LICENSES-runtime.md']]) {
    const buf = readFileSync(join(here, src));
    writeFileSync(join(out, hashed(name, buf)), buf);
  }
  const files = readdirSync(out).sort().map((f) => { const b = readFileSync(join(out, f)); return { file: f, bytes: b.length, gzip: gzipSync(b, { level: 9 }).length }; });
  const manifest = JSON.stringify({ entry, assets, files: files.map(({ file, bytes }) => ({ file, bytes })) }, null, 1) + '\n';
  writeFileSync(join(out, hashed('manifest.json', Buffer.from(manifest))), manifest);
  files.push({ file: hashed('manifest.json', Buffer.from(manifest)), bytes: manifest.length, gzip: gzipSync(manifest).length });
  return { out, assets, files, metafile: res.metafile };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = await build();
  const kb = (n) => (n / 1024).toFixed(1).padStart(9) + ' KB';
  console.log('file'.padEnd(52) + '      raw        gzip');
  for (const f of r.files) console.log(f.file.padEnd(46) + kb(f.bytes) + kb(f.gzip));
  const tot = r.files.reduce((a, f) => ({ bytes: a.bytes + f.bytes, gzip: a.gzip + f.gzip }), { bytes: 0, gzip: 0 });
  console.log('total'.padEnd(46) + kb(tot.bytes) + kb(tot.gzip));
}
