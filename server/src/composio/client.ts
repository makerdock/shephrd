import type { ComposioConnection } from '@shephrd/shared';

/** A connection as Composio lists it (no app name or logo). */
export type RawConnection = Omit<ComposioConnection, 'name' | 'logo'>;
import { redact } from '../redact.ts';

/**
 * Composio's REST API (v3.1, https://docs.composio.dev/reference/api-reference), with plain `fetch`: no SDK. Every call
 * sends the project API key as `x-api-key`, and only to Composio's own host. Errors carry Composio's status and message,
 * redacted, never the key or the request headers.
 *
 * - Sessions (formerly Tool Router): `POST /tool_router/session` makes one for a user id and returns its MCP URL; the
 *   session persists on Composio's side, so Shephrd makes one per user and reuses it (`GET /tool_router/session/:id`).
 * - `POST /tool_router/session/:id/link` → Composio's hosted OAuth page for one toolkit (`redirect_url`).
 * - `GET /connected_accounts?user_ids=…` → the user's connections; `DELETE /connected_accounts/:id` disconnects one.
 * - `GET /tool_router/session/:id/toolkits?search=…` → the whole toolkit catalog (1,800+), searchable, with the session
 *   user's connection on each.
 *
 * `fetch` is injectable so tests never reach Composio (`COMPOSIO_BASE_URL` points it elsewhere too).
 */

export const COMPOSIO_BASE = (process.env.COMPOSIO_BASE_URL ?? 'https://backend.composio.dev').replace(/\/+$/, '');

export class ComposioError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

type Fetch = typeof fetch;

export class ComposioClient {
  private key: string;
  private fetchImpl: Fetch;
  private base: string;

  constructor(key: string, fetchImpl: Fetch = fetch, base = COMPOSIO_BASE) {
    this.key = key;
    this.fetchImpl = fetchImpl;
    this.base = base;
  }

  /** The MCP URL's host is Composio's too; only these hosts ever get the key. */
  static keyHeaders(key: string): Record<string, string> {
    return { 'x-api-key': key };
  }

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', p: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/api/v3.1${p}`, {
        method,
        headers: { ...ComposioClient.keyHeaders(this.key), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ComposioError(502, `Composio is unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      let parsed = false;
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        const m = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message;
        if (m) {
          msg = m;
          parsed = true;
        }
      } catch {
        // not JSON: keep the text
      }
      if (res.status === 401 || res.status === 403) {
        // Composio's own reason names a key-kind mismatch (user/org key sent as a project key); keep the generic line as the lead.
        throw new ComposioError(res.status, parsed ? `Composio rejected the API key: ${msg.slice(0, 300)}` : 'Composio rejected the API key');
      }
      throw new ComposioError(res.status, `Composio ${res.status}: ${msg}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** A cheap authenticated call: throws `ComposioError(401)` for a bad key. */
  async verify(): Promise<void> {
    await this.call('GET', '/toolkits?limit=1');
  }

  /** A new session for `userId`, with Composio's connection management on (agents can hand out a connect link). */
  async createSession(userId: string): Promise<{ id: string; mcpUrl: string }> {
    const r = await this.call<{ session_id?: string; mcp?: { url?: string } }>('POST', '/tool_router/session', {
      user_id: userId,
      manage_connections: { enable: true },
    });
    if (!r.session_id || !r.mcp?.url) throw new ComposioError(502, 'Composio returned a session without an MCP URL');
    return { id: r.session_id, mcpUrl: r.mcp.url };
  }

  /** An existing session's MCP URL, or null when Composio no longer knows it (404). */
  async getSession(id: string): Promise<{ id: string; mcpUrl: string } | null> {
    try {
      const r = await this.call<{ session_id?: string; mcp?: { url?: string } }>('GET', `/tool_router/session/${encodeURIComponent(id)}`);
      return r.mcp?.url ? { id, mcpUrl: r.mcp.url } : null;
    } catch (err) {
      if (err instanceof ComposioError && err.status === 404) return null;
      throw err;
    }
  }

  /** Composio's hosted OAuth page for `toolkit`, on `sessionId`'s user. */
  async link(sessionId: string, toolkit: string): Promise<string> {
    const r = await this.call<{ redirect_url?: string }>('POST', `/tool_router/session/${encodeURIComponent(sessionId)}/link`, { toolkit });
    if (!r.redirect_url) throw new ComposioError(502, 'Composio returned no connect link');
    return r.redirect_url;
  }

  /**
   * One page of the toolkit catalog as the session's user sees it: `search` matches name, slug or description; `slugs`
   * narrows to those toolkits. Up to 50 per page; `cursor` is Composio's opaque `next_cursor`.
   */
  async toolkits(sessionId: string, opts: { search?: string; slugs?: string[]; cursor?: string; limit?: number } = {}): Promise<{ items: SessionToolkit[]; nextCursor: string | null; total: number }> {
    const q = new URLSearchParams({ limit: String(Math.min(Math.max(opts.limit ?? 30, 1), 50)) });
    if (opts.search?.trim()) q.set('search', opts.search.trim().slice(0, 100));
    if (opts.slugs?.length) q.set('toolkits', opts.slugs.join(','));
    if (opts.cursor) q.set('cursor', opts.cursor);
    const r = await this.call<{ items?: RawSessionToolkit[]; next_cursor?: string | null; total_items?: number }>(
      'GET',
      `/tool_router/session/${encodeURIComponent(sessionId)}/toolkits?${q}`,
      undefined,
      10_000,
    );
    return {
      items: (r.items ?? []).filter((i) => i.slug).map((i) => ({
        slug: i.slug!,
        name: i.name || i.slug!,
        logo: typeof i.meta?.logo === 'string' && i.meta.logo.startsWith('https://') ? i.meta.logo : null,
        description: i.meta?.description ?? null,
        authSchemes: i.composio_managed_auth_schemes ?? [],
        noAuth: i.is_no_auth === true,
        connection: i.connected_account && typeof i.connected_account === 'object' && typeof i.connected_account.id === 'string'
          ? { id: i.connected_account.id, status: typeof i.connected_account.status === 'string' ? i.connected_account.status : 'ACTIVE' }
          : null,
      })),
      nextCursor: r.next_cursor ?? null,
      total: r.total_items ?? 0,
    };
  }

  /**
   * Runs one tool as `userId` (`POST /tools/execute/:slug`, the latest tool version) and returns its `data`. Composio
   * answers 200 with `successful: false` when the tool itself failed (a missing connection, Slack's own error): that
   * throws too, with Composio's message (redacted). Callers decide which tools they may run (`slack/summary.ts` runs
   * only read tools).
   */
  async execute<T = unknown>(slug: string, userId: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    const r = await this.call<{ data?: T; successful?: boolean; error?: string | null }>(
      'POST',
      `/tools/execute/${encodeURIComponent(slug)}`,
      { user_id: userId, arguments: args, version: 'latest' },
      timeoutMs,
    );
    if (r.successful === false) throw new ComposioError(502, `${slug} failed: ${String(r.error ?? 'unknown error').slice(0, 300)}`);
    return (r.data ?? {}) as T;
  }

  /** Deletes a connected account (Composio stops using it; the app's own grant is left to the provider). */
  async deleteConnection(id: string): Promise<void> {
    await this.call('DELETE', `/connected_accounts/${encodeURIComponent(id)}`);
  }

  /** Every connection of `userId` (first 100). */
  async connections(userId: string): Promise<RawConnection[]> {
    const r = await this.call<{ items?: { id?: string; toolkit?: { slug?: string }; status?: string; created_at?: string; is_disabled?: boolean }[] }>(
      'GET',
      `/connected_accounts?user_ids=${encodeURIComponent(userId)}&limit=100`,
      undefined,
      8_000,
    );
    return (r.items ?? [])
      .filter((i) => i.id && i.toolkit?.slug && !i.is_disabled)
      .map((i) => {
        const at = i.created_at ? Date.parse(i.created_at) : NaN;
        return { id: i.id!, toolkit: i.toolkit!.slug!, status: i.status ?? 'UNKNOWN', createdAt: Number.isFinite(at) ? at : null };
      });
  }
}

type RawSessionToolkit = {
  slug?: string;
  name?: string;
  is_no_auth?: boolean;
  composio_managed_auth_schemes?: string[];
  meta?: { logo?: string; description?: string };
  connected_account?: { id?: unknown; status?: unknown } | null;
};

/** A toolkit in the session's catalog. */
export interface SessionToolkit {
  slug: string;
  name: string;
  logo: string | null;
  description: string | null;
  authSchemes: string[];
  noAuth: boolean;
  connection: { id: string; status: string } | null;
}
