import type { ComposioApp, ComposioStatus } from '@shephrd/shared';
import { ComposioClient, ComposioError } from './client.ts';
import { apiKey, loadSettings, writeSettings, type ComposioSettings } from './settings.ts';

/**
 * The Composio state behind the routes and the MCP proxy: the key, the user's Composio session (made once, reused) and
 * the per-Workspace switch for Sessions. `fetch` is injectable so tests never reach Composio.
 */

/** The apps the settings offer a button for. Any other toolkit can still be connected by slug, or by an agent. */
export const FEATURED_APPS: readonly { slug: string; name: string }[] = [
  { slug: 'gmail', name: 'Gmail' },
  { slug: 'googlecalendar', name: 'Google Calendar' },
  { slug: 'slack', name: 'Slack' },
  { slug: 'linear', name: 'Linear' },
  { slug: 'notion', name: 'Notion' },
  { slug: 'github', name: 'GitHub' },
];

const SLUG = /^[a-z0-9_-]{2,64}$/;

export class Composio {
  private fetchImpl: typeof fetch;
  private env: NodeJS.ProcessEnv;
  /** One in-flight session lookup at a time. */
  private sessionLookup: Promise<{ id: string; mcpUrl: string }> | null = null;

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

  client(): ComposioClient | null {
    const key = this.key();
    return key ? new ComposioClient(key, this.fetchImpl) : null;
  }

  /** Checks the key with Composio, then saves it (and forgets the session made with the old one). */
  async setKey(raw: string): Promise<void> {
    const key = raw.trim();
    if (apiKey(this.settings(), this.env).source === 'env') throw new ComposioError(409, 'The key comes from COMPOSIO_API_KEY in the server environment; change it there.');
    if (!key || key.length > 512 || /\s/.test(key)) throw new ComposioError(400, 'That does not look like a Composio API key.');
    await new ComposioClient(key, this.fetchImpl).verify();
    writeSettings({ ...this.settings(), apiKey: key, session: null });
  }

  clearKey() {
    if (apiKey(this.settings(), this.env).source === 'env') throw new ComposioError(409, 'The key comes from COMPOSIO_API_KEY in the server environment; remove it there.');
    writeSettings({ ...this.settings(), apiKey: null, session: null });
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

  /** The user's Composio session (its MCP URL): the saved one while Composio still knows it, else a new one. */
  async session(): Promise<{ id: string; mcpUrl: string }> {
    this.sessionLookup ??= this.lookupSession().finally(() => (this.sessionLookup = null));
    return this.sessionLookup;
  }

  private async lookupSession(): Promise<{ id: string; mcpUrl: string }> {
    const c = this.client();
    if (!c) throw new ComposioError(409, 'Composio is not set up: add an API key in Settings → Composio.');
    const s = this.settings();
    if (s.session) {
      const live = await c.getSession(s.session.id);
      if (live) {
        if (live.mcpUrl !== s.session.mcpUrl) writeSettings({ ...s, session: live });
        return live;
      }
    }
    const fresh = await c.createSession(s.userId);
    writeSettings({ ...this.settings(), session: fresh });
    return fresh;
  }

  /** Composio's hosted OAuth page for one app. */
  async connect(toolkit: string): Promise<string> {
    const slug = toolkit.trim().toLowerCase();
    if (!SLUG.test(slug)) throw new ComposioError(400, 'toolkit must be a Composio toolkit slug, like gmail');
    const c = this.client();
    if (!c) throw new ComposioError(409, 'Composio is not set up: add an API key in Settings → Composio.');
    const session = await this.session();
    return c.link(session.id, slug);
  }

  /** The settings' view; `workspaces` are the open ones (id and name) from the fleet. */
  async status(workspaces: { id: string; name: string }[] = []): Promise<ComposioStatus> {
    const s = this.settings();
    const { key, source } = apiKey(s, this.env);
    let connections: ComposioStatus['connections'] = [];
    let error: string | null = null;
    if (key) {
      try {
        connections = await new ComposioClient(key, this.fetchImpl).connections(s.userId);
      } catch (err) {
        error = (err as Error).message;
      }
    }
    const active = new Set(connections.filter((c) => c.status === 'ACTIVE').map((c) => c.toolkit));
    const apps: ComposioApp[] = FEATURED_APPS.map((a) => ({ ...a, connected: active.has(a.slug) }));
    const ws = workspaces.map((w) => ({ id: w.id, name: w.name, sessions: s.sessionWorkspaces.includes(w.id) }));
    return { configured: !!key, keySource: source, userId: s.userId, apps, connections, workspaces: ws, error };
  }
}

/** The server's one instance. */
export const composio = new Composio();
