import fs from 'node:fs';
import path from 'node:path';
import type { SensitiveReason } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * Which MCP servers are sensitive, i.e. off for Sessions until a Workspace opts in (docs/API.md "Agent tools"):
 * - `private-data` and `external-write` come from name lists: the defaults below, which
 *   `<dataDir>/capabilities-sensitive.json` can replace list by list;
 * - `holds-secrets` comes from the config's shape (env vars, headers or a URL query string), which `inventory.ts`
 *   detects without ever reading the values.
 *
 * The override file, every key optional:
 * `{"private-data": [...], "external-write": [...], "not-sensitive": [...]}`. A list that is present replaces that
 * default list; `not-sensitive` names are never sensitive, for any reason (the user's call, holds-secrets included).
 */

/** Reads the screen, mail, meetings or private notes, or drives the computer. */
export const DEFAULT_PRIVATE_DATA = [
  'moneta',
  'wispr-flow',
  'granola',
  'gbrain',
  'cua',
  'cua-driver',
  'computer-use',
  'claude-in-chrome',
];

/** Can write to an outside service. */
export const DEFAULT_EXTERNAL_WRITE = [
  'linear',
  'linear-server',
  'railway',
  'figma',
  'vercel',
  'posthog',
  'wonder',
  'mobbin',
  'github',
  'slack',
  'gmail',
  'notion',
  'apify',
];

export const SENSITIVE_FILE = 'capabilities-sensitive.json';

export interface SensitiveLists {
  privateData: Set<string>;
  externalWrite: Set<string>;
  notSensitive: Set<string>;
}

/** The lists in force: the defaults, with whatever `<dataDir>/capabilities-sensitive.json` replaces. */
export function sensitiveLists(dataDir: string = config.dataDir): { lists: SensitiveLists; error: string | null } {
  const lists: SensitiveLists = {
    privateData: new Set(DEFAULT_PRIVATE_DATA),
    externalWrite: new Set(DEFAULT_EXTERNAL_WRITE),
    notSensitive: new Set(),
  };
  const file = path.join(dataDir, SENSITIVE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { lists, error: null }; // no override: the defaults
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never the parser's message: it quotes the file.
    return { lists, error: `${SENSITIVE_FILE}: not valid JSON, using the default sensitive lists` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { lists, error: `${SENSITIVE_FILE}: not an object, using the default sensitive lists` };
  }
  const o = parsed as Record<string, unknown>;
  const names = (v: unknown): Set<string> | null =>
    Array.isArray(v) ? new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase())) : null;
  lists.privateData = names(o['private-data']) ?? lists.privateData;
  lists.externalWrite = names(o['external-write']) ?? lists.externalWrite;
  lists.notSensitive = names(o['not-sensitive']) ?? lists.notSensitive;
  return { lists, error: null };
}

/**
 * The names a server answers to in the lists: its own name, lower-cased, and for a Claude plugin's
 * `plugin:<plugin>:<server>` both the plugin's and the server's name. A `-mcp`/`_mcp` suffix or `mcp-` prefix is
 * dropped too, so `github-mcp` is `github`.
 */
export function sensitiveKeys(name: string): string[] {
  const lower = name.toLowerCase();
  const parts = lower.startsWith('plugin:') ? lower.split(':').slice(1).filter(Boolean) : [];
  const keys = new Set([lower, ...parts]);
  for (const k of [...keys]) {
    keys.add(k.replace(/[-_]mcp$/, '').replace(/^mcp[-_]/, ''));
  }
  return [...keys];
}

/** Why `name` is sensitive, in a stable order; empty when it isn't. */
export function classify(name: string, holdsSecrets: boolean, lists: SensitiveLists): SensitiveReason[] {
  const keys = sensitiveKeys(name);
  if (keys.some((k) => lists.notSensitive.has(k))) return [];
  const reasons: SensitiveReason[] = [];
  if (keys.some((k) => lists.privateData.has(k))) reasons.push('private-data');
  if (keys.some((k) => lists.externalWrite.has(k))) reasons.push('external-write');
  if (holdsSecrets) reasons.push('holds-secrets');
  return reasons;
}
