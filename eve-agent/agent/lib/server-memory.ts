import { MemoryDocumentConflictError, type MemoryDocumentBackend } from 'eve/memory/file';
import { WORKSPACE_ID } from './shephrd.ts';

/**
 * eve's `fileMemory()` document, kept by the shephrd server (`/api/eve/memory/:workspace/:slot`, server/src/eve/
 * memory-routes.ts) so the notes follow the server, not the machine eve runs on.
 *
 * The Workspace is read from eve's scope key, which eve builds from the session's authenticated principal
 * (`["service", <authenticator>, <issuer>, "workspace:<id>"]`, channels/eve.ts): never from anything the model sends.
 * A key that names no Workspace, or a server that can't be reached (transport error, 5xx), goes to `fallback` (the disk
 * backend) for that call. Versions are the backend's own, so a read from one and a write to the other conflicts and eve
 * re-reads: no silent overwrite.
 */
export const SLOT = 'memory';

export type Send = (method: 'GET' | 'PUT' | 'DELETE', path: string, body: unknown, signal: AbortSignal) => Promise<{ status: number; json: unknown }>;

export function workspaceOfKey(key: string): string | null {
  try {
    const parts: unknown = JSON.parse(key);
    const id = Array.isArray(parts) && parts.length === 4 && typeof parts[3] === 'string' && parts[3].startsWith('workspace:') ? parts[3].slice('workspace:'.length) : '';
    return WORKSPACE_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function serverMemory(send: Send, fallback: MemoryDocumentBackend): MemoryDocumentBackend {
  /** The server's answer, or null when it can't give one (so the caller falls back). */
  async function ask(method: 'GET' | 'PUT', workspace: string, body: unknown, signal: AbortSignal) {
    try {
      const res = await send(method, `/eve/memory/${encodeURIComponent(workspace)}/${SLOT}`, body, signal);
      return res.status >= 500 ? null : res;
    } catch (err) {
      signal.throwIfAborted();
      console.warn(`[eve-agent] memory server unreachable, using the disk fallback: ${(err as Error).message}`);
      return null;
    }
  }
  const doc = (json: unknown) => {
    const o = json as { content?: unknown; version?: unknown } | null;
    if (typeof o?.content !== 'string' || typeof o.version !== 'string') throw new Error('shephrd memory: malformed document');
    return { content: o.content, version: o.version };
  };

  return {
    async read(input) {
      const workspace = workspaceOfKey(input.key);
      if (!workspace) return fallback.read(input);
      const res = await ask('GET', workspace, undefined, input.signal);
      if (!res) return fallback.read(input);
      if (res.status === 404) return null;
      if (res.status !== 200) throw new Error(`shephrd memory read: ${res.status}`);
      return doc(res.json);
    },
    async write(input) {
      const workspace = workspaceOfKey(input.key);
      if (!workspace) return fallback.write(input);
      const res = await ask('PUT', workspace, { content: input.content, expectedVersion: input.expectedVersion }, input.signal);
      if (!res) return fallback.write(input);
      if (res.status === 409) throw new MemoryDocumentConflictError(input.key);
      if (res.status !== 200) throw new Error(`shephrd memory write: ${res.status}`);
      return doc(res.json);
    },
  };
}

/** The real transport: loopback to the shephrd server with the run's secret (lib/shephrd.ts). */
export function httpSend(base: string, secret: string, fetchFn: typeof fetch = fetch): Send {
  return async (method, path, body, signal) => {
    const res = await fetchFn(`${base}${path}`, {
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
      // Not JSON (a proxy's page): the status decides.
    }
    return { status: res.status, json };
  };
}
