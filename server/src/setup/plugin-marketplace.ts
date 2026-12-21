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

/**
 * Null when the shephrd marketplace is fine (or not a directory source, or absent); else why a Claude Session would start
 * without the shephrd plugin. Read-only.
 */
export function marketplaceProblem(o: MarketplaceOpts = {}): string | null {
  const { settings, known } = spots(o);
  const bad = [settings, known].find(stale);
  if (!bad) return null;
  return `Claude Code's shephrd plugin marketplace points at ${bad.dir} (in ${bad.file}), which no longer holds .claude-plugin/marketplace.json, so the plugin fails to load (cache-miss) and this Session can't report back: run \`claude plugin marketplace remove shephrd && claude plugin marketplace add <the shephrd repo>\`.`;
}

function writeJson(file: string, json: Record<string, unknown>): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {}
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
}

/**
 * Repoint a stale directory marketplace at `root`. Returns what changed (files written); `[]` when nothing was stale or
 * it couldn't be repaired (then `marketplaceProblem` still reports it). Never throws.
 */
export function ensureShephrdMarketplace(o: MarketplaceOpts = {}): string[] {
  const { settings, known } = spots(o);
  if (!stale(settings) && !stale(known)) return [];
  const root = o.root ?? REPO_ROOT;
  if (!hasManifest(root)) {
    console.error(`[shephrd] claude plugin marketplace: ${root} has no .claude-plugin/marketplace.json, can't repair`);
    return [];
  }
  const changed: string[] = [];
  try {
    if (stale(settings) && settings.json && settings.entry) {
      (settings.entry.source as Record<string, unknown>).path = root;
      writeJson(settings.file, settings.json);
      changed.push(settings.file);
    }
    if (stale(known) && known.json && known.entry) {
      const src = known.entry.source as Record<string, unknown>;
      if (typeof src.path === 'string') src.path = root;
      known.entry.installLocation = root;
      known.entry.lastUpdated = new Date().toISOString();
      writeJson(known.file, known.json);
      changed.push(known.file);
    }
  } catch (err) {
    console.error(`[shephrd] claude plugin marketplace repair failed: ${(err as Error).message}`);
  }
  if (changed.length) console.log(`[shephrd] claude plugin marketplace "${NAME}" pointed at ${root} (was missing); updated ${changed.join(', ')}`);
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
