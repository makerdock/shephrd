/**
 * The eve app's side of the contract with the shephrd server that runs it (server/src/eve/runtime.ts).
 *
 * The server starts `eve start` with these variables and nothing else secret:
 * - `SHEPHRD_EVE_SECRET`: one random secret per server run. Inbound, eve's route auth accepts only a bearer equal to it
 *   (channels/eve.ts); outbound, every call back to shephrd carries it in `X-Shephrd-Eve`.
 * - `SHEPHRD_PORT`: shephrd's API port on loopback (4848 by default).
 * - `SHEPHRD_EVE_BASE_URL`, `SHEPHRD_EVE_MODEL`, `SHEPHRD_EVE_API_KEY`, `SHEPHRD_EVE_CONTEXT_TOKENS`: the model (agent.ts).
 * - `SHEPHRD_EVE_MEMORY_DIR`: where file memory lived on disk (lib/disk-memory.ts). The server holds it now (lib/server-memory.ts): this is
 *   read to migrate what was saved there, and is the store only when there is no run secret (`eve dev`).
 *
 * Which Workspace a session belongs to is part of its identity: the server sends `X-Shephrd-Workspace` with the bearer,
 * channels/eve.ts records it as the session's principal, and everything here reads it back from `ctx.session.auth`.
 */

export const WORKSPACE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export function apiBase(): string {
  return `http://127.0.0.1:${env('SHEPHRD_PORT') ?? '4848'}/api`;
}

/** The Workspace a session runs for, from the identity channels/eve.ts gave it. Throws when it has none. */
export function workspaceOf(session: { auth: { initiator?: { principalId?: string; attributes?: Record<string, unknown> } | null } }): string {
  const attr = session.auth.initiator?.attributes?.workspaceId;
  const id = typeof attr === 'string' ? attr : '';
  if (!WORKSPACE_ID.test(id)) throw new Error('This session has no shephrd Workspace');
  return id;
}

/** One call to the shephrd server on loopback: the guard's `X-Shephrd` header plus the run's secret. */
export async function shephrd<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const secret = env('SHEPHRD_EVE_SECRET');
  if (!secret) throw new Error('SHEPHRD_EVE_SECRET is not set: this app only runs under the shephrd server');
  const res = await fetch(`${apiBase()}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-shephrd': '1', 'x-shephrd-eve': secret },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: reported below with the status.
  }
  if (!res.ok) {
    const msg = json && typeof json === 'object' && 'error' in json ? String((json as { error: unknown }).error) : text.slice(0, 300);
    throw new Error(`shephrd ${method} ${path}: ${res.status} ${msg}`);
  }
  return json as T;
}

/** What the server tells eve about one Workspace's agent: its instructions and the folder it works in. */
export interface EveContext {
  instructions: string;
  cwd: string;
}

export const workspacePath = (workspaceId: string, rest: string) => `/workspaces/${encodeURIComponent(workspaceId)}/agent${rest}`;
