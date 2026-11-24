import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * Composio settings, in `<dataDir>/composio.json` (mode 0600, never in a repo): the API key, the Composio user id
 * connections belong to, the Workspaces whose Sessions get the tools, and the cached Composio session (its MCP URL).
 *
 * `COMPOSIO_API_KEY` in the server's env wins over the file and can't be changed from the app. The key is only ever
 * read here and sent to Composio in an `x-api-key` header: no route, log line, error or event carries it.
 */

export interface ComposioSettings {
  apiKey: string | null;
  userId: string;
  /** Workspace ids whose Sessions get the Composio tools. */
  sessionWorkspaces: string[];
  /** The Composio session made for `userId` with the current key (sessions don't expire); null until first use. */
  session: { id: string; mcpUrl: string } | null;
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

/** The key in effect and where it came from. */
export function apiKey(s: ComposioSettings = readSettings(), env: NodeJS.ProcessEnv = process.env): { key: string | null; source: 'file' | 'env' | null } {
  const fromEnv = env.COMPOSIO_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  return s.apiKey ? { key: s.apiKey, source: 'file' } : { key: null, source: null };
}
