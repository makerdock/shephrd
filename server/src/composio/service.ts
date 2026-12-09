import { createHash } from 'node:crypto';
import type { ComposioApp, ComposioConnection, ComposioStatus, ComposioToolkitPage } from '@shephrd/shared';
import { ComposioClient, ComposioError } from './client.ts';
import { apiKey, envFilePath, loadSettings, userId, writeSettings, type ComposioSettings } from './settings.ts';

/**
 * The Composio state behind the routes and the MCP proxy: the key, the user's Composio session (made once, reused),
 * the catalog, connect links, disconnecting, and the per-Workspace switch for Sessions. `fetch` is injectable so tests
 * never reach Composio.
 */

/** Quick picks shown before you search. Any of Composio's toolkits can be connected (search, or by an agent). */
export const FEATURED_APPS: readonly { slug: string; name: string }[] = [
  { slug: 'gmail', name: 'Gmail' },
  { slug: 'googlecalendar', name: 'Google Calendar' },
  { slug: 'slack', name: 'Slack' },
  { slug: 'linear', name: 'Linear' },
  { slug: 'notion', name: 'Notion' },
  { slug: 'github', name: 'GitHub' },
];

const SLUG = /^[a-z0-9_-]{2,64}$/;

/** A short fingerprint of a key, so a cached session is only reused with the key (project) it was made with. */
const keyHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 12);

export class Composio {
  private fetchImpl: typeof fetch;
  private env: NodeJS.ProcessEnv;
  /** One in-flight session lookup at a time. */
  private sessionLookup: Promise<{ id: string; mcpUrl: string }> | null = null;
  /** Called after the key changes (set or removed in the app), so running agents pick the tools up or drop them. */
  onKeyChange: () => void = () => {};

  constructor(fetchImpl: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env) {
    this.fetchImpl = fetchImpl;
    this.env = env;
  }

  settings(): ComposioSettings {
    return loadSettings();
  }

  key(): string | null {
    return apiKey(this.settings(), this.env).key;
  }

  userId(): string {
    return userId(this.settings(), this.env);
  }

  client(): ComposioClient | null {
    const key = this.key();
    return key ? new ComposioClient(key, this.fetchImpl) : null;
  }

  private need(): ComposioClient {
    const c = this.client();
    if (!c) throw new ComposioError(409, 'Composio is not set up: add an API key in Settings → Apps, or COMPOSIO_API_KEY in ~/.shephrd/.env.');
    return c;
  }

  /** Checks the key with Composio, then saves it (and forgets the session made with the old one). */
  async setKey(raw: string): Promise<void> {
    const key = raw.trim();
    if (apiKey(this.settings(), this.env).source === 'env') throw new ComposioError(409, 'The key comes from COMPOSIO_API_KEY in the server environment; change it there.');
    if (!key || key.length > 512 || /\s/.test(key)) throw new ComposioError(400, 'That does not look like a Composio API key.');
    // Composio has four key kinds; Shephrd sends `x-api-key`, so only a project key works. A user key is spotted by prefix.
    // Org keys (`x-org-api-key`) are refused rather than routed: verify, sessions and connect links are project-scoped.
    // Scoped project keys have no prefix; Composio's own 401/403 message reaches the user for those.
    if (key.startsWith('uak_')) {
      throw new ComposioError(400, "That's a Composio user key (uak_…). Shephrd needs a project API key: dashboard.composio.dev → your project → Project Settings → API Keys.");
    }
    await new ComposioClient(key, this.fetchImpl).verify();
    writeSettings({ ...this.settings(), apiKey: key, session: null });
    this.onKeyChange();
  }

  /** Forgets the key set in the app; a key in `~/.shephrd/.env` then takes over. */
  clearKey() {
    const src = apiKey(this.settings(), this.env).source;
    if (src === 'env') throw new ComposioError(409, 'The key comes from COMPOSIO_API_KEY in the server environment; remove it there.');
    if (src === 'env-file') throw new ComposioError(409, `The key comes from ${envFilePath(this.env)}; remove the COMPOSIO_API_KEY line there.`);
    writeSettings({ ...this.settings(), apiKey: null, session: null });
    this.onKeyChange();
  }

  setSessions(workspaceId: string, on: boolean) {
    const s = this.settings();
    const set = new Set(s.sessionWorkspaces);
    if (on) set.add(workspaceId);
    else set.delete(workspaceId);
    writeSettings({ ...s, sessionWorkspaces: [...set] });
  }

  sessionsEnabled(workspaceId: string): boolean {
    return this.settings().sessionWorkspaces.includes(workspaceId);
  }

  /** The user's Composio session (its MCP URL): the saved one while it matches the key and user, else a new one. */
  async session(): Promise<{ id: string; mcpUrl: string }> {
    this.sessionLookup ??= this.lookupSession().finally(() => (this.sessionLookup = null));
    return this.sessionLookup;
  }

  private async lookupSession(): Promise<{ id: string; mcpUrl: string }> {
    const c = this.need();
    const s = this.settings();
    const owner = { keyHash: keyHash(this.key()!), userId: this.userId() };
    if (s.session && s.session.keyHash === owner.keyHash && s.session.userId === owner.userId) {
      const live = await c.getSession(s.session.id).catch((err) => {
        // A session another project owns (403) is as good as gone.
        if (err instanceof ComposioError && err.status === 403) return null;
        throw err;
      });
      if (live) {
        if (live.mcpUrl !== s.session.mcpUrl) writeSettings({ ...s, session: { ...live, ...owner } });
        return live;
      }
    }
    const fresh = await c.createSession(owner.userId);
    writeSettings({ ...this.settings(), session: { ...fresh, ...owner } });
    return fresh;
  }

  /** Composio's hosted sign-in page (OAuth, or a form for an API key) for one app. */
  async connect(toolkit: string): Promise<string> {
    const slug = toolkit.trim().toLowerCase();
    if (!SLUG.test(slug)) throw new ComposioError(400, 'toolkit must be a Composio toolkit slug, like gmail');
    const c = this.need();
    const session = await this.session();
    return c.link(session.id, slug);
  }

  /** One page of Composio's catalog, with the user's connection on each. */
  async toolkits(opts: { search?: string; cursor?: string; limit?: number; slugs?: string[] } = {}): Promise<ComposioToolkitPage> {
    const c = this.need();
    const session = await this.session();
    return c.toolkits(session.id, opts);
  }

  /**
   * Disconnects an app: deletes every connection this user has to `toolkit` (the working one and any pending Connect
   * attempts). Returns how many went; 404 when there were none.
   */
  async disconnect(toolkit: string): Promise<number> {
    const slug = toolkit.trim().toLowerCase();
    if (!SLUG.test(slug)) throw new ComposioError(400, 'toolkit must be a Composio toolkit slug, like gmail');
    const c = this.need();
    const mine = (await c.connections(this.userId())).filter((x) => x.toolkit === slug);
    if (!mine.length) throw new ComposioError(404, `No ${slug} connection for this Shephrd.`);
    for (const x of mine) await c.deleteConnection(x.id);
    return mine.length;
  }

  /**
   * Whether the user has a working (ACTIVE) connection to `toolkit`: one `connected_accounts` call, no catalog lookup.
   * Throws `ComposioError(409)` when Composio isn't set up.
   */
  async isConnected(toolkit: string): Promise<boolean> {
    const c = this.need();
    return (await c.connections(this.userId())).some((x) => x.toolkit === toolkit && x.status === 'ACTIVE');
  }

  /** Runs one Composio tool as this Shephrd's user (`ComposioClient.execute`). */
  async execute<T = unknown>(slug: string, args: Record<string, unknown>): Promise<T> {
    return this.need().execute<T>(slug, this.userId(), args);
  }

  /** The user's connections, with each app's name and logo when Composio gives them. */
  async connections(): Promise<ComposioConnection[]> {
    const c = this.need();
    const raw = await c.connections(this.userId());
    const slugs = [...new Set(raw.map((x) => x.toolkit))];
    const names = new Map<string, { name: string; logo: string | null }>();
    if (slugs.length) {
      try {
        const page = await this.toolkits({ slugs, limit: 50 });
        for (const t of page.items) names.set(t.slug, { name: t.name, logo: t.logo });
      } catch {
        // Names are a nicety: the slugs still show.
      }
    }
    // Each Connect click leaves a pending account behind until it completes: show one row per app, the working one
    // when there is one, else the newest attempt.
    const best = new Map<string, (typeof raw)[number]>();
    for (const x of raw) {
      const cur = best.get(x.toolkit);
      const rank = (y: (typeof raw)[number]) => (y.status === 'ACTIVE' ? 2 : 1) * 1e15 + (y.createdAt ?? 0);
      if (!cur || rank(x) > rank(cur)) best.set(x.toolkit, x);
    }
    return [...best.values()].map((x) => ({ ...x, name: names.get(x.toolkit)?.name ?? x.toolkit, logo: names.get(x.toolkit)?.logo ?? null }));
  }

  /** The settings' view; `workspaces` are the open ones (id and name) from the fleet. */
  async status(workspaces: { id: string; name: string }[] = []): Promise<ComposioStatus> {
    const s = this.settings();
    const { key, source } = apiKey(s, this.env);
    let connections: ComposioStatus['connections'] = [];
    let error: string | null = null;
    if (key) {
      try {
        connections = await this.connections();
      } catch (err) {
        error = (err as Error).message;
      }
    }
    const active = new Set(connections.filter((c) => c.status === 'ACTIVE').map((c) => c.toolkit));
    const apps: ComposioApp[] = FEATURED_APPS.map((a) => ({ ...a, connected: active.has(a.slug) }));
    const ws = workspaces.map((w) => ({ id: w.id, name: w.name, sessions: s.sessionWorkspaces.includes(w.id) }));
    return { configured: !!key, keySource: source, envFile: envFilePath(this.env), userId: this.userId(), apps, connections, workspaces: ws, error };
  }
}

/** The server's one instance. */
export const composio = new Composio();
