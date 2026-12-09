import { MemoryDocumentConflictError, type MemoryDocument, type MemoryDocumentBackend } from 'eve/memory/file';

/**
 * eve's `fileMemory()` document, kept by the shephrd server (`/api/eve/memory/:key`, server/src/eve/
 * memory-routes.ts) so the notes follow the server, not the machine eve runs on.
 *
 * The row is keyed by the key eve hands a backend: `memory.scope.key`, an opaque digest (`memscope1_` + base64url
 * SHA-256) of the slot's namespace and the session's authenticated principal (channels/eve.ts). eve builds it, never
 * the model, and it is all a backend receives (the principal itself is not passed), so nothing here reads a Workspace
 * out of it: a principal with no Workspace gets its own document like any other.
 *
 * The server is the only store. `legacy` (the disk backend, where memory lived before the server kept it) is read, never
 * written: when the server has no document for a key (404) and disk does, that document is sent to the server once
 * (create-only) and the server's copy is what comes back, so notes saved before the move are not orphaned. A server
 * that fails (transport error, 5xx, any refusal) is an error for that call, not a quiet write to disk: two copies that
 * drift apart would lose whichever the next read does not see. Disk is the store only when there is no run secret
 * (`eve dev`, memory.ts), and then the server is never asked.
 */

export type Send = (method: 'GET' | 'PUT', path: string, body: unknown, signal: AbortSignal) => Promise<{ status: number; json: unknown }>;

/** Exactly what eve's `createMemoryScope` produces; the server's route takes nothing else (memory-store.ts). */
export const SCOPE_KEY = /^memscope1_[A-Za-z0-9_-]{43}$/;

export function serverMemory(send: Send, legacy: MemoryDocumentBackend): MemoryDocumentBackend {
  const pathOf = (key: string) => {
    if (!SCOPE_KEY.test(key)) throw new Error('shephrd memory: not an eve memory scope key');
    return `/eve/memory/${key}`;
  };
  const doc = (json: unknown): MemoryDocument => {
    const o = json as { content?: unknown; version?: unknown } | null;
    if (typeof o?.content !== 'string' || typeof o.version !== 'string') throw new Error('shephrd memory: malformed document');
    return { content: o.content, version: o.version };
  };
  /** The server's document, or null on a 404; anything else it answers is thrown. */
  async function get(key: string, signal: AbortSignal): Promise<MemoryDocument | null> {
    const res = await send('GET', pathOf(key), undefined, signal);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`shephrd memory read: ${res.status}`);
    return doc(res.json);
  }
  /** The document disk still holds for this key, if any. A disk that can't be read must not take memory down with it. */
  async function legacyDoc(key: string, signal: AbortSignal): Promise<MemoryDocument | null> {
    try {
      return await legacy.read({ key, signal });
    } catch (err) {
      signal.throwIfAborted();
      console.warn(`[eve-agent] the disk memory for this scope could not be read, not migrated: ${(err as Error).message}`);
      return null;
    }
  }

  return {
    async read(input) {
      const found = await get(input.key, input.signal);
      if (found) return found;
      const old = await legacyDoc(input.key, input.signal);
      if (!old) return null;
      const res = await send('PUT', pathOf(input.key), { content: old.content, expectedVersion: null }, input.signal);
      if (res.status === 200) return doc(res.json);
      // Another turn created it between the two calls: theirs is the document now.
      if (res.status === 409) return get(input.key, input.signal);
      throw new Error(`shephrd memory migrate: ${res.status}`);
    },
    async write(input) {
      const res = await send('PUT', pathOf(input.key), { content: input.content, expectedVersion: input.expectedVersion }, input.signal);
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
