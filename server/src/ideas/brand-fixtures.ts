import fs from 'node:fs';
import path from 'node:path';

/** Fixture trees for the brand normaliser (tests only): the layouts Emberline and Pickle Swap actually left, and the canonical one. */

export const svg = (fill: string, label = 'mark') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120"><title>${label}</title><rect width="120" height="120" fill="#FFFFFF"/><circle cx="60" cy="60" r="40" fill="${fill}"/></svg>\n`;
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

function put(root: string, rel: string, body: string | Buffer, mtime?: Date) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  if (mtime) fs.utimesSync(f, mtime, mtime);
}

/** The brand's first half, as Emberline has it: DESIGN.md and tokens in `design/brand/`. */
export function writeSystem(root: string, mtime?: Date) {
  put(root, 'design/brand/DESIGN.md', `# Emberline design system\n\n> Keep the thread warm.\n\n${'The brand in words. '.repeat(30)}\n`, mtime);
  put(root, 'design/brand/tokens.json', JSON.stringify({ name: 'Emberline', color: { ember: '#E4572E', ink: '#1B1B1F', paper: '#FAF5EF' } }), mtime);
  put(root, 'design/brand/tokens.css', ':root{--ember:#E4572E;--ink:#1B1B1F;--paper:#FAF5EF}\n', mtime);
}

/** Emberline: `01-thread/`, `02-index/`, `03-banked/`, each with mark.svg, mono.svg, DESIGN.md and tokens. */
export function writeEmberline(root: string, mtime?: Date) {
  writeSystem(root, mtime);
  [
    ['01-thread', 'Thread', '#E4572E'],
    ['02-index', 'Index', '#1B1B1F'],
    ['03-banked', 'Banked', '#2E86AB'],
  ].forEach(([dir, name, fill]) => {
    put(root, `design/brand/${dir}/mark.svg`, svg(fill!, name), mtime);
    put(root, `design/brand/${dir}/mono.svg`, svg('#000000', `${name} mono`), mtime);
    put(root, `design/brand/${dir}/DESIGN.md`, `# ${name}\n\nA mark built on the idea of ${name!.toLowerCase()}. ${'It fits the brand. '.repeat(10)}\n`, mtime);
    put(root, `design/brand/${dir}/tokens.json`, JSON.stringify({ color: { primary: fill, ground: '#FAF5EF' } }), mtime);
    put(root, `design/brand/${dir}/tokens.css`, `:root{--primary:${fill};--ground:#FAF5EF}\n`, mtime);
  });
}

/** Pickle Swap: loose SVGs in `design/brand/` and `logo-options.html`. */
export function writePickleSwap(root: string, mtime?: Date) {
  const files: [string, string][] = [
    ['gherkin-stamp.svg', '#4C9A2A'],
    ['jar-lid.svg', '#B5651D'],
    ['swap-arrows.svg', '#2F6B3A'],
    ['swap-arrows-mono.svg', '#000000'],
  ];
  for (const [f, fill] of files) put(root, `design/brand/${f}`, svg(fill, f), mtime);
  put(
    root,
    'design/brand/logo-options.html',
    `<!doctype html><html><body>${files.map(([f]) => `<figure><img src="${f}" alt="${f.startsWith('gherkin') ? 'Gherkin Stamp' : f}"></figure>`).join('')}</body></html>\n`,
    mtime,
  );
}

/** The canonical layout: `option-{1,2,3}/{brand.json, brand.md, logo.png}`. */
export function writeCanonical(root: string, names = ['Lumen', 'Kite', 'Orbit'], mtime?: Date) {
  names.forEach((name, i) => {
    const n = i + 1;
    put(root, `design/brand/option-${n}/brand.json`, JSON.stringify({ name, tagline: `${name} tagline`, palette: [{ name: 'Ink', hex: '#112233' }], recommended: n === 2 }), mtime);
    put(root, `design/brand/option-${n}/brand.md`, `# ${name}\n`, mtime);
    put(root, `design/brand/option-${n}/logo.png`, PNG, mtime);
  });
}

/** Every file under `dir` → its bytes as a hex string, to prove nothing was changed or removed. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(dir, f)] = fs.readFileSync(f).toString('hex');
    }
  };
  walk(dir);
  return out;
}
