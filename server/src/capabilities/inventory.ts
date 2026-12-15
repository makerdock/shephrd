import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CapabilityHarness,
  CapabilityInventory,
  CapabilityScope,
  McpHarnessEntry,
  McpInventoryEntry,
  McpTransport,
  SkillInventoryEntry,
} from '@shephrd/shared';
import { config } from '../config.ts';
import { redact } from '../redact.ts';
import { SENSITIVE_FILE, classify, sensitiveLists } from './sensitive.ts';

/**
 * What MCP servers and skills each harness (Claude, Codex, Devin) is configured with on this machine, read from the
 * harnesses' own config files under an injectable HOME. It never runs a harness CLI and never starts an MCP server.
 *
 * Names only. For each server it keeps the name, transport, scope, enabled flag and the command's basename; env values,
 * header values, args and URL query strings are never copied into any object (they are only checked for being
 * non-empty, which sets `holds-secrets`). `~/.claude.json` is large and holds other keys (OAuth, project history): only
 * `mcpServers` and `projects[*].mcpServers` are read out of it.
 *
 * Sources:
 * - Claude: `~/.claude.json` `mcpServers` (user) and `projects[<path>].mcpServers` (project); `~/.claude/settings.json`
 *   `enabledPlugins` (`name@marketplace: true`) → each plugin's `.mcp.json` (as `plugin:<plugin>:<server>`, `<plugin>` the
 *   manifest name from `.claude-plugin/plugin.json`, which is what Claude Code uses, see `pluginName`) and
 *   `skills/` (as `<plugin>:<skill>`), the plugin found through `~/.claude/plugins/installed_plugins.json` or the
 *   plugin cache; `~/.claude/skills`; and for each `projectDirs` repo its `.mcp.json` and `.claude/skills`.
 * - Codex: `$CODEX_HOME/config.toml` `[mcp_servers.*]` (only table names and the `command`/`url`/`enabled` keys are
 *   read; secret-bearing keys are only checked for presence), `$CODEX_HOME/skills`, `~/.agents/skills`.
 * - Devin: `~/.config/devin/mcp_config.json`, `~/.config/devin/skills`, `~/.config/cognition/skills`,
 *   `~/.agents/skills`.
 *
 * `capabilityInventory` caches per options and rebuilds only when the mtime of a file or folder it read changed.
 */

export interface InventoryOptions {
  /** Defaults to the user's home. */
  home?: string;
  /** Defaults to `$CODEX_HOME`, or `<home>/.codex` (always `<home>/.codex` when `home` is given). */
  codexHome?: string;
  /** Where `capabilities-sensitive.json` lives. Defaults to `config.dataDir`. */
  dataDir?: string;
  /** Repos whose `.mcp.json` and `.claude/skills` count as project scope. */
  projectDirs?: string[];
  now?: () => number;
}

/** One server as one config file states it, values already dropped. */
interface FoundMcp {
  harness: CapabilityHarness;
  name: string;
  scope: CapabilityScope;
  transport: McpTransport;
  command: string | null;
  enabled: boolean;
  holdsSecrets: boolean;
}

interface FoundSkill {
  harness: CapabilityHarness;
  name: string;
  scope: CapabilityScope;
  /** The skill's folder (holds `SKILL.md`). Server-side only: never part of the wire inventory. */
  dir: string;
  /** The skills folder it was found in. */
  base: string;
}

/** Where a Claude skill's folder is, by name: what the eve orchestrator loads a body from. Never sent to a client. */
export interface SkillFolder {
  scope: CapabilityScope;
  dir: string;
  /** The skills folder that holds it (a project skill: the repo's `.claude/skills`). */
  base: string;
}

interface Resolved {
  home: string;
  codexHome: string;
  dataDir: string;
  projectDirs: string[];
}

/** Everything one build read, so the cache can tell when to rebuild. */
class Reader {
  readonly watched = new Set<string>();
  readonly errors: string[] = [];
  readonly mcps: FoundMcp[] = [];
  readonly skills: FoundSkill[] = [];
  readonly home: string;
  constructor(home: string) {
    this.home = home;
  }

  /** `~/…` for a path under home, so an error names the file without the user's home path. */
  show(p: string): string {
    return p === this.home || p.startsWith(this.home + path.sep) ? '~' + p.slice(this.home.length) : p;
  }

  /** The file's text, or null when it doesn't exist. Other read failures are errors, in words. */
  text(file: string): string | null {
    this.watched.add(file);
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.errors.push(`${this.show(file)}: could not be read (${code ?? 'error'})`);
      return null;
    }
  }

  /** The file as JSON, or null when missing or invalid (invalid is an error; never the parser's message, it quotes the file). */
  json(file: string): unknown {
    const raw = this.text(file);
    if (raw === null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      this.errors.push(`${this.show(file)}: not valid JSON`);
      return null;
    }
  }

  /** Folder names under `dir` that hold a `SKILL.md` (symlinked folders count; dot folders don't). */
  skillDir(dir: string, harness: CapabilityHarness, scope: CapabilityScope, prefix = ''): void {
    this.watched.add(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') this.errors.push(`${this.show(dir)}: could not be listed (${code ?? 'error'})`);
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      if (!fs.existsSync(path.join(dir, e.name, 'SKILL.md'))) continue;
      this.skills.push({ harness, name: prefix + e.name, scope, dir: path.join(dir, e.name), base: dir });
    }
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): boolean =>
  isObject(v) ? Object.keys(v).length > 0 : Array.isArray(v) ? v.length > 0 : typeof v === 'string' && v.trim() !== '';

/** True when the URL carries a query string. The URL itself is never kept. */
function urlHasQuery(url: string): boolean {
  try {
    return new URL(url).search.length > 1;
  } catch {
    return url.includes('?');
  }
}

/**
 * The command's basename (`npx`, `uvx`, `node`), never its path or arguments. A command written with its arguments in
 * one string (`npx -y pkg`, `node /x/server.js`) is cut at the first argument. Anything that still looks like a
 * secret, or isn't a plain program name, gives null.
 */
export function commandName(cmd: unknown): string | null {
  if (typeof cmd !== 'string') return null;
  const s = cmd.trim();
  if (!s) return null;
  const head = s.match(/^(.*?)\s+(?=[-/$"'~.])/)?.[1] ?? s;
  const base = (path.basename(head).split(/\s+/)[0] ?? '').replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 64);
  if (!base || redact(base) !== base) return null;
  return base;
}

function jsonTransport(entry: Record<string, unknown>): McpTransport {
  const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
  if (type === 'stdio') return 'stdio';
  if (type === 'http' || type === 'streamable-http' || type === 'streamablehttp') return 'http';
  if (type === 'sse') return 'sse';
  if (type) return 'unknown';
  if (typeof entry.command === 'string') return 'stdio';
  if (typeof entry.url === 'string' || typeof entry.serverUrl === 'string') return 'http';
  return 'unknown';
}

/** A Claude/Devin-style `{name: {type, command, url, env, headers, disabled}}` map, reduced to names and shape. */
function jsonServers(r: Reader, servers: unknown, harness: CapabilityHarness, scope: CapabilityScope, prefix = ''): void {
  if (!isObject(servers)) return;
  for (const [name, entry] of Object.entries(servers)) {
    if (!isObject(entry)) continue;
    const transport = jsonTransport(entry);
    const url = typeof entry.url === 'string' ? entry.url : typeof entry.serverUrl === 'string' ? entry.serverUrl : '';
    r.mcps.push({
      harness,
      name: prefix + name,
      scope,
      transport,
      command: transport === 'stdio' ? commandName(entry.command) : null,
      enabled: entry.disabled !== true && entry.enabled !== false,
      holdsSecrets: nonEmpty(entry.env) || nonEmpty(entry.headers) || (url !== '' && urlHasQuery(url)),
    });
  }
}

// --- Claude -----------------------------------------------------------------------------------------------------

/** Where an enabled plugin's files are: installed_plugins.json first, else the newest version in the plugin cache. */
function pluginRoot(r: Reader, home: string, key: string, installed: unknown): string | null {
  const entries = isObject(installed) && isObject(installed.plugins) ? installed.plugins[key] : undefined;
  if (Array.isArray(entries)) {
    const list = entries.filter(isObject);
    const pick = list.find((e) => e.scope === 'user') ?? list[0];
    if (pick && typeof pick.installPath === 'string') return pick.installPath;
  }
  const at = key.lastIndexOf('@');
  if (at <= 0) return null;
  const dir = path.join(home, '.claude', 'plugins', 'cache', key.slice(at + 1), key.slice(0, at));
  r.watched.add(dir);
  try {
    const versions = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(dir, e.name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return versions[0] ?? null;
  } catch {
    return null;
  }
}

/** A plugin name Claude Code accepts: kebab-case-ish, no spaces or separators. */
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * The name Claude Code gives a plugin, which is what its tools (`mcp__plugin_<name>_<server>__*`) and skills
 * (`<name>:<skill>`) carry: the `name` in the plugin's own `.claude-plugin/plugin.json`. It can differ from the
 * `enabledPlugins` key (`vercel-plugin@vercel` installs a plugin whose manifest says `vercel`). No manifest, or a
 * name that isn't a plain plugin name → the key's part before `@`.
 */
function pluginName(r: Reader, root: string, key: string): string {
  const manifest = r.json(path.join(root, '.claude-plugin', 'plugin.json'));
  if (isObject(manifest) && typeof manifest.name === 'string' && PLUGIN_NAME.test(manifest.name)) return manifest.name;
  return key.includes('@') ? key.slice(0, key.lastIndexOf('@')) : key;
}

function readClaude(r: Reader, o: Resolved): void {
  const claudeJson = r.json(path.join(o.home, '.claude.json'));
  if (isObject(claudeJson)) {
    // Only these two keys: the file also holds OAuth state and project history.
    jsonServers(r, claudeJson.mcpServers, 'claude', 'user');
    if (isObject(claudeJson.projects)) {
      for (const project of Object.values(claudeJson.projects)) {
        if (isObject(project)) jsonServers(r, project.mcpServers, 'claude', 'project');
      }
    }
  }

  const settings = r.json(path.join(o.home, '.claude', 'settings.json'));
  const enabled = isObject(settings) && isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
  const keys = Object.entries(enabled)
    .filter(([, on]) => on === true)
    .map(([k]) => k);
  if (keys.length) {
    const installed = r.json(path.join(o.home, '.claude', 'plugins', 'installed_plugins.json'));
    for (const key of keys) {
      const root = pluginRoot(r, o.home, key, installed);
      if (!root) continue;
      const plugin = pluginName(r, root, key);
      const mcpJson = r.json(path.join(root, '.mcp.json'));
      if (isObject(mcpJson)) {
        jsonServers(r, isObject(mcpJson.mcpServers) ? mcpJson.mcpServers : mcpJson, 'claude', 'plugin', `plugin:${plugin}:`);
      }
      r.skillDir(path.join(root, 'skills'), 'claude', 'plugin', `${plugin}:`);
    }
  }

  r.skillDir(path.join(o.home, '.claude', 'skills'), 'claude', 'user');
  for (const dir of o.projectDirs) {
    const mcpJson = r.json(path.join(dir, '.mcp.json'));
    if (isObject(mcpJson)) jsonServers(r, mcpJson.mcpServers, 'claude', 'project');
    r.skillDir(path.join(dir, '.claude', 'skills'), 'claude', 'project');
  }
}

// --- Codex ------------------------------------------------------------------------------------------------------

/** A TOML key path (`mcp_servers."my server".env`) split into its parts. */
function tomlPath(s: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t' || s[i] === '.') i++;
    if (i >= s.length) break;
    const q = s[i];
    if (q === '"' || q === "'") {
      const end = s.indexOf(q, i + 1);
      parts.push(s.slice(i + 1, end < 0 ? s.length : end));
      i = end < 0 ? s.length : end + 1;
    } else {
      let j = i;
      while (j < s.length && s[j] !== '.' && s[j] !== ' ' && s[j] !== '\t') j++;
      parts.push(s.slice(i, j));
      i = j;
    }
  }
  return parts;
}

/** A TOML basic or literal string at the start of `v`, or null. Used for `command` and `url` only. */
function tomlString(v: string): string | null {
  const q = v[0];
  if (q === "'") {
    const end = v.indexOf("'", 1);
    return end < 0 ? null : v.slice(1, end);
  }
  if (q !== '"') return null;
  let out = '';
  for (let i = 1; i < v.length; i++) {
    const c = v[i];
    if (c === '\\') {
      out += v[++i] ?? '';
      continue;
    }
    if (c === '"') return out;
    out += c;
  }
  return null;
}

/** `[` minus `]` outside quoted strings, to follow an array across lines. */
function bracketDelta(s: string): number {
  let d = 0;
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === '#') break;
    else if (c === '[') d++;
    else if (c === ']') d--;
  }
  return d;
}

const SECRET_TABLES = new Set(['env', 'http_headers', 'env_http_headers']);
const SECRET_KEYS = new Set(['env', 'http_headers', 'env_http_headers', 'bearer_token_env_var', 'bearer_token', 'env_vars']);

/** These forwarded names carry local routing, not credentials. Unknown or multiline arrays stay conservative. */
function onlyRoutingEnvVars(value: string): boolean {
  return /^\[\s*(?:(?:"(?:HERDR_PANE_ID|SHEPHRD_PORT|SHEPHRD_CLOUD)"|'(?:HERDR_PANE_ID|SHEPHRD_PORT|SHEPHRD_CLOUD)')\s*,?\s*)*\]\s*(?:#.*)?$/.test(value);
}

/**
 * `[mcp_servers.<name>]` tables from a Codex `config.toml`, by a line scanner that follows multi-line strings and
 * arrays so their contents are never mistaken for tables. Only `command`, `url` and `enabled` are parsed; the secret
 * keys and sub-tables (`env`, `http_headers`, `env_http_headers`, `bearer_token_env_var`) are only seen to be there.
 */
export function codexServers(text: string): Omit<FoundMcp, 'harness' | 'scope'>[] {
  const servers = new Map<string, Omit<FoundMcp, 'harness' | 'scope'>>();
  const server = (name: string) => {
    let s = servers.get(name);
    if (!s) {
      s = { name, transport: 'unknown', command: null, enabled: true, holdsSecrets: false };
      servers.set(name, s);
    }
    return s;
  };
  let table: string[] = [];
  let multi: string | null = null;
  let depth = 0;
  for (const line of text.split(/\r?\n/)) {
    if (multi) {
      if (line.includes(multi)) multi = null;
      continue;
    }
    if (depth > 0) {
      depth += bracketDelta(line);
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('[')) {
      const inner = t.replace(/^\[\[?/, '').replace(/\]\]?\s*(#.*)?$/, '');
      table = tomlPath(inner);
      if (table[0] === 'mcp_servers' && table[1] !== undefined) server(table[1]);
      continue;
    }
    const m = t.match(/^((?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*'))*)\s*=\s*(.*)$/);
    if (!m) continue;
    const keyPath = tomlPath(m[1] ?? '');
    const value = m[2] ?? '';
    // Follow values that span lines before deciding anything else about this one.
    for (const d of ['"""', "'''"]) {
      if (value.startsWith(d) && value.indexOf(d, 3) < 0) multi = d;
    }
    if (value.startsWith('[')) depth = Math.max(0, bracketDelta(value));

    const full = [...table, ...keyPath];
    if (full[0] !== 'mcp_servers' || full[1] === undefined) continue;
    const s = server(full[1]);
    const rest = full.slice(2);
    if (rest.length === 0) continue; // `mcp_servers.x = {…}` inline: listed, shape unknown
    const key = rest[0] ?? '';
    if (rest.length > 1) {
      if (SECRET_TABLES.has(key)) s.holdsSecrets = true; // `[mcp_servers.x.env]` FOO = … or `env.FOO = …`
      continue;
    }
    if (key === 'command') {
      s.transport = 'stdio';
      s.command = commandName(tomlString(value));
    } else if (key === 'url') {
      s.transport = 'http';
      const url = tomlString(value);
      if (url && urlHasQuery(url)) s.holdsSecrets = true;
    } else if (key === 'enabled') {
      s.enabled = !/^false\b/.test(value);
    } else if (key === 'env_vars' && onlyRoutingEnvVars(value)) {
      // The installed Shephrd MCP forwards its pane and server address. Keep reporting available by default.
    } else if (SECRET_KEYS.has(key)) {
      // Presence only: an empty `{}`, `[]` or `""` holds nothing.
      if (!/^(\{\s*\}|\[\s*\]|""|'')\s*(#.*)?$/.test(value)) s.holdsSecrets = true;
    }
  }
  return [...servers.values()];
}

function readCodex(r: Reader, o: Resolved): void {
  const toml = r.text(path.join(o.codexHome, 'config.toml'));
  if (toml !== null) {
    for (const s of codexServers(toml)) r.mcps.push({ ...s, harness: 'codex', scope: 'user' });
  }
  r.skillDir(path.join(o.codexHome, 'skills'), 'codex', 'user');
  r.skillDir(path.join(o.home, '.agents', 'skills'), 'codex', 'user');
}

// --- Devin ------------------------------------------------------------------------------------------------------

function readDevin(r: Reader, o: Resolved): void {
  const cfg = r.json(path.join(o.home, '.config', 'devin', 'mcp_config.json'));
  if (isObject(cfg)) jsonServers(r, cfg.mcpServers, 'devin', 'user');
  r.skillDir(path.join(o.home, '.config', 'devin', 'skills'), 'devin', 'user');
  r.skillDir(path.join(o.home, '.config', 'cognition', 'skills'), 'devin', 'user');
  r.skillDir(path.join(o.home, '.agents', 'skills'), 'devin', 'user');
}

// --- Build + cache ----------------------------------------------------------------------------------------------

/** When one harness lists a name more than once, the broadest scope describes it; any occurrence's secrets count. */
const SCOPE_RANK: Record<CapabilityScope, number> = { user: 0, project: 1, plugin: 2, shephrd: 3, composio: 4, claudeai: 5 };

function resolve(opts: InventoryOptions): Resolved {
  const home = opts.home ?? os.homedir();
  return {
    home,
    codexHome: opts.codexHome ?? (opts.home ? path.join(home, '.codex') : (process.env.CODEX_HOME ?? path.join(home, '.codex'))),
    dataDir: opts.dataDir ?? config.dataDir,
    projectDirs: [...new Set(opts.projectDirs ?? [])].sort(),
  };
}

function build(o: Resolved, now: number): { inventory: CapabilityInventory; watched: string[]; folders: Map<string, SkillFolder> } {
  const r = new Reader(o.home);
  readClaude(r, o);
  readCodex(r, o);
  readDevin(r, o);
  r.watched.add(path.join(o.dataDir, SENSITIVE_FILE));
  const { lists, error } = sensitiveLists(o.dataDir);
  if (error) r.errors.push(error);

  const mcps = new Map<string, { harnesses: Partial<Record<CapabilityHarness, McpHarnessEntry>>; secrets: boolean }>();
  for (const f of r.mcps) {
    let m = mcps.get(f.name);
    if (!m) {
      m = { harnesses: {}, secrets: false };
      mcps.set(f.name, m);
    }
    m.secrets ||= f.holdsSecrets;
    const prev = m.harnesses[f.harness];
    if (!prev || SCOPE_RANK[f.scope] < SCOPE_RANK[prev.scope]) {
      m.harnesses[f.harness] = { present: true, enabled: f.enabled, scope: f.scope, transport: f.transport, command: f.command };
    }
  }
  const mcpList: McpInventoryEntry[] = [...mcps.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, m]) => {
      const sensitiveReasons = classify(name, m.secrets, lists);
      return { name, harnesses: m.harnesses, sensitive: sensitiveReasons.length > 0, sensitiveReasons };
    });

  const skills = new Map<string, Partial<Record<CapabilityHarness, CapabilityScope>>>();
  for (const s of r.skills) {
    const h = skills.get(s.name) ?? {};
    const prev = h[s.harness];
    if (!prev || SCOPE_RANK[s.scope] < SCOPE_RANK[prev]) h[s.harness] = s.scope;
    skills.set(s.name, h);
  }
  const skillList: SkillInventoryEntry[] = [...skills.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, harnesses]) => ({ name, harnesses }));

  // Claude's skills, the nearest scope winning as in the list above.
  const folders = new Map<string, SkillFolder>();
  for (const s of r.skills) {
    if (s.harness !== 'claude') continue;
    const prev = folders.get(s.name);
    if (!prev || SCOPE_RANK[s.scope] < SCOPE_RANK[prev.scope]) folders.set(s.name, { scope: s.scope, dir: s.dir, base: s.base });
  }

  return {
    inventory: { mcps: mcpList, skills: skillList, errors: r.errors, builtAt: now },
    watched: [...r.watched].sort(),
    folders,
  };
}

/** Builds the inventory now, with no cache. */
export function buildInventory(opts: InventoryOptions = {}): CapabilityInventory {
  return build(resolve(opts), (opts.now ?? Date.now)()).inventory;
}

function mtimes(paths: string[]): string {
  return paths
    .map((p) => {
      try {
        return `${p}:${fs.statSync(p).mtimeMs}`;
      } catch {
        return `${p}:-`;
      }
    })
    .join('\n');
}

const cache = new Map<string, { signature: string; watched: string[]; inventory: CapabilityInventory; folders: Map<string, SkillFolder> }>();

function cached(opts: InventoryOptions) {
  const o = resolve(opts);
  const key = JSON.stringify(o);
  const hit = cache.get(key);
  if (hit && mtimes(hit.watched) === hit.signature) return hit;
  const { inventory, watched, folders } = build(o, (opts.now ?? Date.now)());
  const entry = { signature: mtimes(watched), watched, inventory, folders };
  cache.set(key, entry);
  return entry;
}

/**
 * The inventory, rebuilt only when a file or folder the last build read (or found missing) has a different mtime.
 * Adding a skill changes its parent folder's mtime; enabling a plugin changes `settings.json`'s.
 */
export function capabilityInventory(opts: InventoryOptions = {}): CapabilityInventory {
  return cached(opts).inventory;
}

/** The same cached build's Claude skill folders (`skill-catalog.ts` and `agent-instructions/read.ts` read a SKILL.md from one). */
export function capabilitySkillFolders(opts: InventoryOptions = {}): ReadonlyMap<string, SkillFolder> {
  return cached(opts).folders;
}

/** Tests: forget every cached inventory. */
export function clearInventoryCache(): void {
  cache.clear();
}
