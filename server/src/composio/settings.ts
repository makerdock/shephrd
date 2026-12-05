import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { readEnvFile } from '../secrets/env.ts';
import { keyLookup } from '../secrets/registry.ts';

/**
 * Composio settings, in `<dataDir>/composio.json` (mode 0600, never in a repo): the API key, the Composio user id
 * connections belong to, the Workspaces whose Sessions get the tools, and the cached Composio session (its MCP URL).
 *
 * The key can also come from `COMPOSIO_API_KEY` in the server's env or in `~/.shephrd/.env` (`apiKey`, below). It is
 * only ever read here and sent to Composio in an `x-api-key` header: no route, log line, error or event carries it.
 */

export interface ComposioSettings {
  apiKey: string | null;
  userId: string;
  /** Workspace ids whose Sessions get the Composio tools. */
  sessionWorkspaces: string[];
  /**
   * The Composio session (sessions don't expire), with the key fingerprint and user id it was made for: it is reused
   * only while both still match. Null until first use.
   */
  session: { id: string; mcpUrl: string; keyHash?: string; userId?: string } | null;
}

const file = () => path.join(config.dataDir, 'composio.json');

export function readSettings(): ComposioSettings {
  let raw: Partial<ComposioSettings> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<ComposioSettings>;
  } catch {
    // No file yet (or an unreadable one): defaults, and a user id is made on the first write.
  }
  return {
    apiKey: typeof raw.apiKey === 'string' && raw.apiKey ? raw.apiKey : null,
    userId: typeof raw.userId === 'string' && raw.userId ? raw.userId : `shephrd-${randomUUID().slice(0, 8)}`,
    sessionWorkspaces: Array.isArray(raw.sessionWorkspaces) ? raw.sessionWorkspaces.filter((s): s is string => typeof s === 'string') : [],
    session: raw.session && typeof raw.session.id === 'string' && typeof raw.session.mcpUrl === 'string' ? raw.session : null,
  };
}

export function writeSettings(s: ComposioSettings) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
  fs.chmodSync(file(), 0o600);
}

/** The settings, with a user id made and saved on first use so it stays stable. */
export function loadSettings(): ComposioSettings {
  const s = readSettings();
  if (!fs.existsSync(file())) writeSettings(s);
  return s;
}

/**
 * `KEY=value` lines of an env file (`#` comments, optional `export`, single or double quotes). Only the names asked
 * for are returned; nothing else in the file is read into the server.
 * The env file Shephrd reads Composio settings from: `SHEPHRD_ENV_FILE`, else `<dataDir>/.env` (`~/.shephrd/.env`).
 * Both now live in `secrets/env.ts` (shared with calls); re-exported here so existing imports keep working.
 */
export { envFilePath, parseEnvFile } from '../secrets/env.ts';

/** `COMPOSIO_API_KEY` and `COMPOSIO_USER_ID` from the server's env, then from the env file. */
export function composioEnv(env: NodeJS.ProcessEnv = process.env): { key: string | null; keyFrom: 'env' | 'env-file' | null; userId: string | null } {
  // No env file: fine (`readEnvFile` answers `{}`).
  const file = readEnvFile(['COMPOSIO_API_KEY', 'COMPOSIO_USER_ID'], env);
  const procKey = env.COMPOSIO_API_KEY?.trim();
  const fileKey = file.COMPOSIO_API_KEY?.trim();
  return {
    key: procKey || fileKey || null,
    keyFrom: procKey ? 'env' : fileKey ? 'env-file' : null,
    userId: env.COMPOSIO_USER_ID?.trim() || file.COMPOSIO_USER_ID?.trim() || null,
  };
}

/**
 * The key in effect and where it came from. The server's own env wins (it can't be changed from the app), then a key
 * set in the app (Settings → Apps), then `~/.shephrd/.env`, so removing the app's key falls back to the env file.
 */
export function apiKey(_s: ComposioSettings = readSettings(), env: NodeJS.ProcessEnv = process.env): { key: string | null; source: 'file' | 'env' | 'env-file' | null } {
  // The lookup order lives in the secrets registry (`secrets/registry.ts` `composio`).
  const k = keyLookup('composio', env);
  if (!k) return { key: null, source: null };
  const kind = k.location.kind;
  // A host env file the server was started with is the server's env too: the app's key can't override it.
  const fromProcess = kind === 'server-env' || !!env.COMPOSIO_API_KEY?.trim();
  return { key: k.value, source: fromProcess ? 'env' : kind === 'app-file' ? 'file' : 'env-file' };
}

/** The Composio user id: `COMPOSIO_USER_ID` (env or env file) when set, else the one made on first use. */
export function userId(s: ComposioSettings = readSettings(), env: NodeJS.ProcessEnv = process.env): string {
  return composioEnv(env).userId ?? s.userId;
}
