import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * Reading keys from the environment: the server's own `process.env` first, then Shephrd's env file
 * (`SHEPHRD_ENV_FILE`, else `<dataDir>/.env`, i.e. `~/.shephrd/.env`, where `request_secret` saves keys). Shared by
 * Composio (`composio/settings.ts`) and calls (`calls/openai.ts`). Only the names asked for are read out of the file,
 * and the file is read on every call, so a key added there works without a restart. Nothing here logs a value.
 */

/**
 * `KEY=value` lines of an env file (`#` comments, optional `export`, single or double quotes). Only the names asked
 * for are returned; nothing else in the file is read into the server.
 */
export function parseEnvFile(text: string, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || !names.includes(m[1]!)) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (v) out[m[1]!] = v;
  }
  return out;
}

/** The env file Shephrd reads keys from: `SHEPHRD_ENV_FILE`, else `<dataDir>/.env` (`~/.shephrd/.env`). */
export const envFilePath = (env: NodeJS.ProcessEnv = process.env) => env.SHEPHRD_ENV_FILE || path.join(config.dataDir, '.env');

/** `names` from the env file (only those), or `{}` when there is no file. */
export function readEnvFile(names: readonly string[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  try {
    return parseEnvFile(fs.readFileSync(envFilePath(env), 'utf8'), names);
  } catch {
    // No env file: fine.
    return {};
  }
}

/** One key: the server's env wins, then the env file. Null when neither sets it. */
export function envValue(name: string, env: NodeJS.ProcessEnv = process.env): { value: string | null; from: 'env' | 'env-file' | null } {
  const proc = env[name]?.trim();
  if (proc) return { value: proc, from: 'env' };
  const file = readEnvFile([name], env)[name]?.trim();
  return file ? { value: file, from: 'env-file' } : { value: null, from: null };
}
