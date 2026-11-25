import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CapabilityInventory } from '@shephrd/shared';
import { redact } from '../redact.ts';
import type { ResolvedCapabilities } from './policy.ts';

/**
 * The Codex mirror (plan Q2): a Codex Session gets the user's Claude **user** MCP servers that Codex's own config lacks,
 * as `-c mcp_servers.<name>.command=…`/`args=…` (stdio) or `url=…` (http) launch overrides, but only for a server whose
 * config holds no secret. A secret on a command line shows in `ps`, so a server with env vars, headers, a URL with a
 * query string or credentials, or an argument that looks like a token is skipped, and the user is told to add it with
 * `codex mcp add` instead.
 *
 * Candidates come from the inventory (names only): Claude scope `user`, enabled there, Codex lacks it, the Session's
 * policy doesn't deny it (sensitive servers stay off until opted in), not `shephrd` (Codex has its own entry), not a
 * plugin's, and a bare TOML key (`CODEX_KEY`). Each candidate is then re-checked on the real `~/.claude.json` entry at
 * launch. The command, args and URL are read only here, only into the returned argv: they are never stored, logged,
 * put in an error or a note, or written to any file. Notes and skip reasons carry the server's name and a reason in
 * words, nothing from its config.
 */

/** A Codex `-c` dotted path segment that needs no quoting (same as `launch.ts`). */
const CODEX_KEY = /^[A-Za-z0-9_-]+$/;

/** Keys a mirrored Claude entry may have. Anything else (an auth helper, OAuth settings, …) is not mirrored. */
const ALLOWED_KEYS = new Set(['type', 'command', 'args', 'url', 'env', 'headers']);

export type MirrorSkipReason = 'holds-secrets' | 'token-like-arg' | 'unsupported';

export interface CodexMirror {
  /** `-c` overrides, ready to append to Codex's argv. */
  args: string[];
  /** Names mirrored, sorted. */
  mirrored: string[];
  /** Candidates not mirrored, with why (names and reasons only). */
  skipped: { name: string; reason: MirrorSkipReason }[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): boolean =>
  isObject(v) ? Object.keys(v).length > 0 : Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim() !== '' : v != null;

/** A TOML basic string: `"…"` with `\`, `"` and every control character escaped. */
export function tomlString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out + '"';
}

/** A TOML array of basic strings. */
export function tomlArray(items: string[]): string {
  return `[${items.map(tomlString).join(', ')}]`;
}

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Words that name a credential, as a flag (`--api-key`), an assignment (`token=`) or a scheme (`Bearer`). */
const SECRET_WORD = /(token|secret|passw(or)?d|\bpwd\b|bearer|credential|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|auth(orization)?\s*[=:]|\bkey\s*[=:])/i;

/**
 * True when `s` looks like it carries a credential: a typed token `redact.ts` knows, a credential word, a long hex
 * string, or a long high-entropy run of token characters. Errs toward true: skipping a server only costs the user a
 * `codex mcp add`, mirroring a secret puts it in `ps`.
 */
export function looksSecret(s: string): boolean {
  if (redact(s) !== s) return true;
  if (SECRET_WORD.test(s)) return true;
  for (const run of s.match(/[A-Za-z0-9+_=-]{20,}/g) ?? []) {
    if (/^[0-9a-fA-F]{32,}$/.test(run)) return true;
    const digits = /[0-9]/.test(run);
    const mixedCase = /[a-z]/.test(run) && /[A-Z]/.test(run);
    if (entropy(run) >= 3.5 && (digits || (mixedCase && run.length >= 32))) return true;
  }
  return false;
}

/** The URL when it is plain `http(s)` with no credentials, query, fragment or token-like path; else why not. */
function cleanUrl(raw: string): { url: string } | { reason: MirrorSkipReason } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { reason: raw.includes('?') ? 'holds-secrets' : 'unsupported' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { reason: 'unsupported' };
  if (u.username || u.password || u.search.length > 1 || u.hash.length > 1 || raw.includes('?')) return { reason: 'holds-secrets' };
  if (looksSecret(decodeURIComponent(u.pathname)) || looksSecret(u.hostname)) return { reason: 'token-like-arg' };
  return { url: raw };
}

/** One Claude entry → its `-c` values, or why it can't be mirrored. Never returns anything from a skipped entry. */
function mirrorEntry(name: string, entry: unknown): { args: string[] } | { reason: MirrorSkipReason } {
  if (!isObject(entry)) return { reason: 'unsupported' };
  if (nonEmpty(entry.env) || nonEmpty(entry.headers)) return { reason: 'holds-secrets' };
  if (Object.keys(entry).some((k) => !ALLOWED_KEYS.has(k))) return { reason: 'unsupported' };
  const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
  const prefix = `mcp_servers.${name}`;

  const stdio = type === 'stdio' || (!type && typeof entry.command === 'string');
  const http = type === 'http' || type === 'streamable-http' || type === 'streamablehttp' || (!type && typeof entry.url === 'string');
  if (stdio) {
    if (typeof entry.command !== 'string' || !entry.command.trim() || entry.url !== undefined) return { reason: 'unsupported' };
    const list = entry.args ?? [];
    if (!Array.isArray(list) || !list.every((a): a is string => typeof a === 'string')) return { reason: 'unsupported' };
    if (looksSecret(entry.command) || list.some(looksSecret)) return { reason: 'token-like-arg' };
    const out = ['-c', `${prefix}.command=${tomlString(entry.command)}`];
    if (list.length) out.push('-c', `${prefix}.args=${tomlArray(list)}`);
    return { args: out };
  }
  if (http) {
    if (typeof entry.url !== 'string' || entry.command !== undefined || entry.args !== undefined) return { reason: 'unsupported' };
    const url = cleanUrl(entry.url);
    if ('reason' in url) return url;
    return { args: ['-c', `${prefix}.url=${tomlString(url.url)}`] };
  }
  // sse (Codex speaks stdio and streamable HTTP only) or an unknown type.
  return { reason: 'unsupported' };
}

/** Names the mirror considers, from the inventory and the Session's resolved policy alone (no config values). */
export function mirrorCandidates(inventory: CapabilityInventory, resolved: ResolvedCapabilities): string[] {
  const denied = new Set(resolved.deniedMcps);
  return inventory.mcps
    .filter((m) => {
      const c = m.harnesses.claude;
      if (!c?.present || !c.enabled || c.scope !== 'user') return false;
      if (m.harnesses.codex?.present === true) return false;
      if (m.name === 'shephrd' || m.name.startsWith('plugin:') || !CODEX_KEY.test(m.name)) return false;
      return !denied.has(m.name);
    })
    .map((m) => m.name)
    .sort();
}

/**
 * Pure: the mirror for `candidates` over the Claude `mcpServers` map (the top-level, user-scope one). A candidate the
 * map doesn't have (the config changed since the inventory was built) is skipped as `unsupported`.
 */
export function codexMirror(candidates: string[], claudeUserServers: unknown): CodexMirror {
  const servers = isObject(claudeUserServers) ? claudeUserServers : {};
  const out: CodexMirror = { args: [], mirrored: [], skipped: [] };
  for (const name of [...new Set(candidates)].sort()) {
    if (name === 'shephrd' || name.startsWith('plugin:') || !CODEX_KEY.test(name)) continue;
    const entry = Object.hasOwn(servers, name) ? servers[name] : undefined;
    const r = entry === undefined ? { reason: 'unsupported' as const } : mirrorEntry(name, entry);
    if ('reason' in r) out.skipped.push({ name, reason: r.reason });
    else {
      out.args.push(...r.args);
      out.mirrored.push(name);
    }
  }
  return out;
}

/** `~/.claude.json` `mcpServers`, read for this launch only. Null when missing or unreadable (nothing is mirrored). */
export function readClaudeUserServers(home: string = os.homedir()): unknown {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as { mcpServers?: unknown };
    return isObject(raw) ? raw.mcpServers : null;
  } catch {
    return null;
  }
}

/** The mirror for one Codex Session launch: candidates from the inventory and policy, re-checked on the real config. */
export function codexMirrorForLaunch(inventory: CapabilityInventory, resolved: ResolvedCapabilities, home?: string): CodexMirror {
  const candidates = mirrorCandidates(inventory, resolved);
  if (!candidates.length) return { args: [], mirrored: [], skipped: [] };
  return codexMirror(candidates, readClaudeUserServers(home));
}

/** A skipped server, in words: names and reasons only. */
export function mirrorSkipNote(name: string, reason: MirrorSkipReason): string {
  const why =
    reason === 'holds-secrets'
      ? 'its Claude config holds secrets (env, headers or a URL query)'
      : reason === 'token-like-arg'
        ? 'its Claude config has an argument or URL that looks like a token'
        : "its Claude config isn't a plain stdio or HTTP server";
  return `${name}: not mirrored into Codex because ${why}; add it with \`codex mcp add\``;
}

/**
 * Drift notes for the inventory's `errors` (no new wire fields): each Claude user server Codex lacks that the mirror
 * will never pass on because the inventory already marks it `holds-secrets`. Inventory-only, so it reads no config
 * value; a token-like argument is only found at launch (see `codexMirrorForLaunch`'s `skipped`).
 */
export function codexMirrorNotes(inventory: CapabilityInventory): string[] {
  return inventory.mcps
    .filter((m) => {
      const c = m.harnesses.claude;
      return (
        c?.present === true &&
        c.enabled &&
        c.scope === 'user' &&
        m.harnesses.codex?.present !== true &&
        m.name !== 'shephrd' &&
        !m.name.startsWith('plugin:') &&
        m.sensitiveReasons.includes('holds-secrets')
      );
    })
    .map((m) => mirrorSkipNote(m.name, 'holds-secrets'));
}

/** The inventory with the mirror's drift notes appended to `errors` (a new object; the cached one is not changed). */
export function withCodexMirrorNotes(inventory: CapabilityInventory): CapabilityInventory {
  const notes = codexMirrorNotes(inventory);
  return notes.length ? { ...inventory, errors: [...inventory.errors, ...notes] } : inventory;
}
