import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBin, run } from './exec.ts';

/**
 * Keeps Claude Code's `shephrd` plugin marketplace pointing at a directory that exists. Local Sessions get every shephrd
 * tool (`report_to_workspace`, `todo_*`, `publish_artifact`) only from the `shephrd@shephrd` plugin; when the marketplace
 * was added from a directory (`claude plugin marketplace add <dir>`) that is later deleted (a dev checkout, a cleaned-up
 * worktree), `claude plugin list` says `failed to load — Marketplace shephrd failed to load: cache-miss` and every new
 * Session starts with no shephrd MCP. The two records that name the directory:
 *
 * - `<claude config>/settings.json` → `extraKnownMarketplaces.shephrd.source = {source: 'directory', path}`
 * - `<claude config>/plugins/known_marketplaces.json` → `shephrd.source.path` and `shephrd.installLocation`
 *
 * `ensureShephrdMarketplace` repoints a directory source whose path has no `.claude-plugin/marketplace.json` at the
 * server's own repo root (never a Session worktree), touching nothing else. Idempotent and cheap: run it at server start
 * and before each local Claude launch. A marketplace from git/github, or none at all, is left alone.
 */

const NAME = 'shephrd';
/** The server's own checkout: `server/src/setup` → repo root. */
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

export interface MarketplaceOpts {
  /** Claude's config dir. Default `$CLAUDE_CONFIG_DIR` or `~/.claude`. Tests: a temp dir. */
  configDir?: string;
  /** The directory to point at. Default: this server's repo root. */
  root?: string;
  /** Tests: the home dir (for `~/.shephrd/worktrees`) and the temp dirs a target may not be under. */
  home?: string;
  tmpDirs?: string[];
}

const configDirOf = (o: MarketplaceOpts) => o.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
const hasManifest = (dir: string) => fs.existsSync(path.join(dir, '.claude-plugin', 'marketplace.json'));
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** One JSON file and the part of it that names the shephrd marketplace. */
interface Spot {
  file: string;
  /** The parsed file, or null when it is missing. */
  json: Record<string, unknown> | null;
  /** The marketplace's entry in it (`null` when there is none). */
  entry: Record<string, unknown> | null;
  /** The directory the entry names, when it is a directory source. */
  dir: string | null;
  unreadable: boolean;
}

function spot(file: string, pick: (j: Record<string, unknown>) => unknown, dirOf: (e: Record<string, unknown>) => unknown): Spot {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { file, json: null, entry: null, dir: null, unreadable: false };
  }
  try {
    const json = JSON.parse(text);
    if (!isObj(json)) throw new Error('not an object');
    const e = pick(json);
    const entry = isObj(e) ? e : null;
    const src = entry && isObj(entry.source) ? entry.source : null;
    const dir = entry && src?.source === 'directory' ? dirOf(entry) : null;
    return { file, json, entry, dir: typeof dir === 'string' && dir ? dir : null, unreadable: false };
  } catch {
    return { file, json: null, entry: null, dir: null, unreadable: true };
  }
}

function spots(o: MarketplaceOpts): { settings: Spot; known: Spot } {
  const dir = configDirOf(o);
  return {
    settings: spot(
      path.join(dir, 'settings.json'),
      (j) => (isObj(j.extraKnownMarketplaces) ? j.extraKnownMarketplaces[NAME] : null),
      (e) => (e.source as Record<string, unknown>).path,
    ),
    known: spot(
      path.join(dir, 'plugins', 'known_marketplaces.json'),
      (j) => j[NAME],
      (e) => e.installLocation ?? (e.source as Record<string, unknown>).path,
    ),
  };
}

const stale = (s: Spot) => s.dir !== null && !hasManifest(s.dir);

const under = (dir: string, parent: string) => dir === parent || dir.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Why `dir` must not be written into Claude's config (it is temporary and will be deleted), or null. */
function unsafeReason(dir: string, o: MarketplaceOpts): string | null {
  const d = real(dir);
  const home = o.home ?? os.homedir();
  const temps = [...(o.tmpDirs ?? ['/tmp', os.tmpdir()])].map(real);
  if (under(d, path.join(real(home), '.shephrd', 'worktrees'))) return `${dir} is a Shephrd Session worktree`;
  if (temps.some((t) => under(d, t))) return `${dir} is in a temporary directory`;
  try {
    if (fs.statSync(path.join(d, '.git')).isFile()) return `${dir} is a git worktree`;
  } catch {}
  return null;
}

/** The main checkout of a git worktree (from its `.git` file's `gitdir:` line), when it is a safe, valid marketplace. */
function mainCheckoutOf(dir: string, o: MarketplaceOpts): string | null {
  try {
    const line = fs.readFileSync(path.join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    const main = line?.match(/^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/)?.[1];
    return main && hasManifest(main) && !unsafeReason(main, o) ? main : null;
  } catch {
    return null;
  }
}

/** The directory to point the marketplace at, or why there is none. */
function target(o: MarketplaceOpts): { dir: string } | { problem: string } {
  const root = o.root ?? REPO_ROOT;
  const why = unsafeReason(root, o);
  if (!why) return hasManifest(root) ? { dir: root } : { problem: `${root} has no .claude-plugin/marketplace.json` };
  const main = mainCheckoutOf(root, o);
  return main ? { dir: main } : { problem: `${why}, and its main checkout is not known` };
}

/**
 * Null when the shephrd marketplace is fine (or not a directory source, or absent); else why a Claude Session would start
 * without the shephrd plugin: a directory source that no longer exists, a config file that can't be parsed (never
 * overwritten), or no safe directory to repair it with. Read-only.
 */
export function marketplaceProblem(o: MarketplaceOpts = {}): string | null {
  const { settings, known } = spots(o);
  const broken = [settings, known].find((s) => s.unreadable);
  if (broken) return `Claude Code's ${broken.file} is not valid JSON, so Shephrd can't check or repair the shephrd plugin marketplace there and this Session may start without its shephrd tools: fix or delete that file.`;
  const bad = [settings, known].find(stale);
  if (!bad) return null;
  const t = target(o);
  const cant = 'problem' in t ? ` Shephrd can't repair it: ${t.problem}.` : '';
  return `Claude Code's shephrd plugin marketplace points at ${bad.dir} (in ${bad.file}), which no longer holds .claude-plugin/marketplace.json, so the plugin fails to load (cache-miss) and this Session can't report back.${cant} Run \`claude plugin marketplace remove shephrd && claude plugin marketplace add <the shephrd repo>\`.`;
}

/** Re-read `file`, apply `edit` to the fresh content if it is still stale, write atomically; never leaves a .tmp behind. */
function patch(file: string, stillStale: (j: Record<string, unknown>) => boolean, edit: (j: Record<string, unknown>) => void): boolean {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!isObj(json) || !stillStale(json)) return false;
    edit(json);
    let mode = 0o600;
    try {
      mode = fs.statSync(file).mode & 0o777;
    } catch {}
    fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n', { mode });
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    console.error(`[shephrd] claude plugin marketplace repair of ${file} failed: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Repoint a stale directory marketplace at a safe directory (the repo root, else a worktree's main checkout; never a
 * temporary path). Returns the files written; `[]` when nothing was stale or it couldn't be repaired (then
 * `marketplaceProblem` still says why). Never throws.
 */
export function ensureShephrdMarketplace(o: MarketplaceOpts = {}): string[] {
  const { settings, known } = spots(o);
  if (!stale(settings) && !stale(known)) return [];
  const t = target(o);
  if ('problem' in t) {
    console.error(`[shephrd] claude plugin marketplace: can't repair, ${t.problem}`);
    return [];
  }
  const dead = (d: unknown) => typeof d === 'string' && !hasManifest(d);
  const changed: string[] = [];
  if (stale(settings)) {
    const entry = (j: Record<string, unknown>) => (j.extraKnownMarketplaces as Record<string, Record<string, Record<string, unknown>>>)[NAME]!.source!;
    const ok = patch(settings.file, (j) => isObj(j.extraKnownMarketplaces) && isObj(entry(j)) && entry(j).source === 'directory' && dead(entry(j).path), (j) => (entry(j).path = t.dir));
    if (ok) changed.push(settings.file);
  }
  if (stale(known)) {
    const entry = (j: Record<string, unknown>) => j[NAME] as Record<string, unknown>;
    const ok = patch(
      known.file,
      (j) => isObj(entry(j)) && isObj(entry(j).source) && (entry(j).source as Record<string, unknown>).source === 'directory' && dead(entry(j).installLocation ?? (entry(j).source as Record<string, unknown>).path),
      (j) => {
        const src = entry(j).source as Record<string, unknown>;
        if (typeof src.path === 'string') src.path = t.dir;
        entry(j).installLocation = t.dir;
        entry(j).lastUpdated = new Date().toISOString();
      },
    );
    if (ok) changed.push(known.file);
  }
  if (changed.length) console.log(`[shephrd] claude plugin marketplace "${NAME}" pointed at ${t.dir} (was missing); updated ${changed.join(', ')}`);
  return changed;
}

/** At server start: repair, then ask Claude to refresh the marketplace and plugin cache (best effort, never blocks or throws). */
export async function repairShephrdMarketplaceAtStart(o: MarketplaceOpts = {}): Promise<void> {
  if (!ensureShephrdMarketplace(o).length) return;
  const claude = findBin('claude');
  if (!claude) return;
  for (const args of [['plugin', 'marketplace', 'update', NAME], ['plugin', 'update', `${NAME}@${NAME}`]]) {
    const r = await run(claude, args, { timeoutMs: 60_000 }).catch(() => null);
    console.log(`[shephrd] claude ${args.join(' ')}: ${r ? (r.code === 0 ? 'ok' : `exit ${r.code} ${(r.stderr || r.stdout).trim().slice(-160)}`) : 'failed to run'}`);
  }
}
