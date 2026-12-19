/**
 * Server-level secrets from a cloud box's `request_secret` (#): a key pasted into one box is also kept on this server, so
 * every new box gets it and the user is never asked for it again. The value goes into Shephrd's own env file
 * (`envFilePath`, 0600) and its name into `<dataDir>/box-secrets.json`: ONLY names in that list reach boxes, so the other
 * keys in the server's env file never do. Which names qualify: ending `_API_KEY` or `_TOKEN`, except the ones with their own
 * path (`GH_TOKEN`, `GITHUB_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`). The value is registered with `redact` and never logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { addLiteralSecret } from '../redact.ts';
import { envFilePath, readEnvFile } from './env.ts';
import { upsertEnv } from './envfile.ts';

const OWN_PATH = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
export const SERVER_SAVED_NOTE = 'Saved for all cloud boxes; remove it in Settings → Keys.';
const listFile = () => path.join(config.dataDir, 'box-secrets.json');

/** Whether a pasted secret of this name is also saved on the server by default. */
export const savesAtServer = (name: string) => /(_API_KEY|_TOKEN)$/.test(name) && !OWN_PATH.has(name);

export function serverSavedNames(): string[] {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(listFile(), 'utf8'));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Save `name=value` in the server's env file and remember the name. Throws without the value in the message. */
export function saveServerSecret(name: string, value: string): void {
  addLiteralSecret(value);
  upsertEnv(envFilePath(), name, value);
  const names = serverSavedNames();
  if (!names.includes(name)) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(listFile(), JSON.stringify([...names, name]), { mode: 0o600 });
  }
  console.log(`[secrets] server secret saved: ${name}`);
}

/** The server-saved keys a new box gets (name → value), `except` left out (NoMac's key goes by Instabox Secret). */
export function serverSecretsForBox(except: readonly string[] = ['NOMAC_API_KEY']): Record<string, string> {
  const names = serverSavedNames().filter((n) => !except.includes(n));
  return names.length ? readEnvFile(names) : {};
}
