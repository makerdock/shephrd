import { z } from 'zod';
import type { ComposioToolkit } from '@shephrd/shared';
import type { Composio } from './service.ts';

/**
 * The Workspace agent's Composio tools (workspace-agent/agent.ts registers them on its in-process `shephrd` MCP
 * server): `connect_app` turns "connect my Gmail" into Composio's hosted sign-in link, and `list_apps` shows what is
 * connected or searches the catalog. They never act in an app; that goes through the `composio` MCP server and its
 * approval gate (proxy.ts). Each returns plain text for the agent.
 */

const json = (v: unknown) => JSON.stringify(v, null, 2);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The toolkit "gmail", "Google Calendar" or "notion" means, from one catalog search: exact slug, then exact name, then the first hit. */
export function pickToolkit(query: string, items: ComposioToolkit[]): ComposioToolkit | null {
  const q = norm(query);
  return items.find((t) => t.slug === query.trim().toLowerCase()) ?? items.find((t) => norm(t.name) === q || norm(t.slug) === q) ?? items[0] ?? null;
}

export const connectAppTool = {
  description:
    'Get a sign-in link to connect one outside app through Composio (any of 1,800+: Gmail, Slack, Linear, Notion, Google Calendar, HubSpot…). Pass the app as the user said it ("gmail", "Google Calendar") or a Composio toolkit slug. Reply to the user with the returned `url` as a markdown link, e.g. [Connect Gmail](url); they sign in on Composio\'s page (OAuth, or a form for an API key), and the app is connected for you and Sessions. Says so when it is already connected or needs no connection.',
  schema: { app: z.string().min(1).max(100).describe('The app: a name or a Composio toolkit slug.') },
  async run(svc: Composio, a: { app: string }): Promise<string> {
    if (!svc.key()) return 'Composio is not set up yet: the user adds a Composio API key in Settings → Apps (or COMPOSIO_API_KEY in ~/.shephrd/.env). Tell them that.';
    const page = await svc.toolkits({ search: a.app, limit: 8 });
    const t = pickToolkit(a.app, page.items);
    if (!t) return `No Composio app matches "${a.app}". Ask the user which app they mean, or call list_apps with a search.`;
    const others = page.items.filter((x) => x.slug !== t.slug).slice(0, 4).map((x) => `${x.name} (${x.slug})`);
    if (t.noAuth) return json({ app: t.name, slug: t.slug, status: 'no connection needed', note: 'Its tools work as they are: find them with COMPOSIO_SEARCH_TOOLS.' });
    if (t.connection?.status === 'ACTIVE') return json({ app: t.name, slug: t.slug, status: 'already connected', note: 'Use it through the composio tools.' });
    const url = await svc.connect(t.slug);
    return json({
      app: t.name,
      slug: t.slug,
      url,
      reply: `Reply with this as a markdown link: [Connect ${t.name}](${url}). After the user signs in, call list_apps to confirm, then use the app.`,
      ...(others.length ? { otherMatches: others } : {}),
    });
  },
};

export const listAppsTool = {
  description:
    "Composio apps: with no `search`, the apps the user connected (and pending ones); with `search`, matching apps from Composio's catalog with whether each is connected.",
  schema: { search: z.string().max(100).optional().describe('Search the catalog by name or what it does, e.g. "crm" or "calendar".') },
  async run(svc: Composio, a: { search?: string }): Promise<string> {
    if (!svc.key()) return 'Composio is not set up yet: the user adds a Composio API key in Settings → Apps (or COMPOSIO_API_KEY in ~/.shephrd/.env).';
    if (a.search?.trim()) {
      const page = await svc.toolkits({ search: a.search, limit: 15 });
      return json({
        total: page.total,
        apps: page.items.map((t) => ({ name: t.name, slug: t.slug, connected: t.connection?.status === 'ACTIVE', noAuth: t.noAuth || undefined, about: t.description?.slice(0, 120) })),
      });
    }
    const conns = await svc.connections();
    if (!conns.length) return 'No apps connected yet. Use connect_app to get a sign-in link.';
    return json(conns.map((c) => ({ name: c.name, slug: c.toolkit, status: c.status === 'ACTIVE' ? 'connected' : `pending (${c.status})` })));
  },
};
