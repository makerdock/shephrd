/**
 * Run the Workspace logo run (`src/workspaces/logos.ts`) outside the server, against real repos:
 *
 *   SHEPHRD_DATA_DIR=$(mktemp -d) node scripts/fetch-logos.ts wH=/path/to/repo w13P=/path/to/other
 *   SHEPHRD_DATA_DIR=$(mktemp -d) node scripts/fetch-logos.ts --from-state --force --sheet sheet.json
 *
 * Each Workspace gets one real headless read-only Claude Code run plus the scan, exactly as the server does it; logos
 * land in `$SHEPHRD_DATA_DIR/logos/` and the `workspace_logos` table. The repos are only read.
 *
 *   --from-state          every Workspace the running server reports (`GET 127.0.0.1:$SHEPHRD_PORT/api/state`)
 *   --force               run even when a logo is already recorded (the "Refetch logo" path)
 *   --override id=file    record `file` as the Workspace's logo (kind `manual`), for a repo with no usable logo
 *   --sheet out.json      write a contact sheet (each Workspace, its pick, the scan's top candidates) for
 *                         the Mac's `--render-logo-sheet`
 *   --live                allow writing into the live data dir (`~/.shephrd`); refused without it. The server never
 *                         needs a restart for this: it reads the table and the files when it next starts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.ts';
import { profilable } from '../src/workspaces/profile.ts';
import { LogoFetcher, readRecord } from '../src/workspaces/logos.ts';
import { discoverLogos } from '../src/workspaces/logo-discovery.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const values = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]!] : []));
const pair = (arg: string) => {
  const [id, ...rest] = arg.split('=');
  return { id: id!, value: rest.join('=') };
};

if (path.resolve(config.dataDir) === path.join(os.homedir(), '.shephrd') && !flag('--live')) {
  console.error('This writes into the live server data (~/.shephrd). Pass --live to mean it, or set SHEPHRD_DATA_DIR.');
  process.exit(2);
}

const optionArgs = new Set(['--sheet', '--override']);
let workspaces: { id: string; name: string; label?: string; root: string | null }[] = args
  .filter((a, i) => !a.startsWith('--') && !optionArgs.has(args[i - 1] ?? '') && a.includes('='))
  .map((a) => pair(a))
  .map(({ id, value }) => ({ id, name: id, root: path.resolve(value) }));
if (flag('--from-state')) {
  const res = await fetch(`http://127.0.0.1:${config.port}/api/state`);
  const state = (await res.json()) as { workspaces: { id: string; name: string; root: string | null; profile?: { name: string | null } }[] };
  workspaces = [...workspaces, ...state.workspaces.map((w) => ({ id: w.id, name: w.profile?.name ?? w.name, label: w.name, root: w.root }))];
}
const overrides = values('--override').map(pair);
if (!workspaces.length && !overrides.length) {
  console.error('usage: node scripts/fetch-logos.ts [--from-state] [--force] [--live] [--sheet out.json] [--override id=file] [id=root …]');
  process.exit(2);
}

const fetcher = new LogoFetcher(() => {});
const started = Date.now();
const named = workspaces.map((ws) => ({ ...ws, names: [ws.id === ws.name ? null : ws.name, ws.label] }));
if (flag('--force')) {
  fetcher.observe(named.map((ws) => ({ ...ws, root: null })), profilable); // names only
  for (const ws of workspaces) fetcher.refetch(ws.id, ws.root, profilable);
} else fetcher.observe(named, profilable);
await fetcher.idle();
for (const { id, value } of overrides) {
  const ws = workspaces.find((w) => w.id === id);
  const root = ws?.root ?? readRecord(id)?.root;
  if (!root) {
    console.error(`--override ${id}: no root known for that Workspace`);
    process.exit(1);
  }
  const ok = await fetcher.override(id, root, path.resolve(value));
  console.log(`override ${id} ← ${value}: ${ok ? 'stored' : 'FAILED'}`);
}

const sheet = workspaces.map((ws) => {
  const logo = fetcher.logo(ws.id, ws.root);
  const rec = readRecord(ws.id);
  const png = fetcher.file(ws.id, ws.root)?.file ?? null;
  const top = ws.root && profilable(ws.root) ? discoverLogos(ws.root, [], [ws.name, ws.label]).slice(0, 6) : [];
  console.log(`${ws.id}\t${ws.name}\t${logo?.status ?? '-'}\t${logo?.kind ?? '-'}\t${logo?.source ?? '-'}`);
  return {
    id: ws.id,
    name: ws.name,
    root: ws.root,
    status: logo?.status ?? null,
    ground: logo?.ground ?? null,
    kind: logo?.kind ?? null,
    source: logo?.source ?? null,
    png,
    original: rec?.file ? path.join(fetcher.dir, rec.file) : null,
    candidates: top.map((c) => `${c.kind} ${c.rel}${c.width ? ` ${c.width}×${c.height}` : ''}`),
  };
});
for (const out of values('--sheet')) fs.writeFileSync(out, `${JSON.stringify(sheet, null, 2)}\n`);
console.log(`${workspaces.length} Workspace(s) in ${Math.round((Date.now() - started) / 1000)} s; logos in ${fetcher.dir}`);
