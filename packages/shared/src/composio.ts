/**
 * Composio (composio.dev): outside apps (Gmail, Slack, Linear, Notion, Google Calendar…) for the Workspace agent and,
 * per Workspace, its Sessions, through Composio's managed OAuth and its Sessions MCP server. The API key stays on the
 * server (`<dataDir>/composio.json`, mode 0600, or `COMPOSIO_API_KEY`); nothing here ever carries it.
 * See docs/API.md "Composio".
 */

/** An app the user connected (a Composio connected account). */
export interface ComposioConnection {
  id: string;
  /** Composio's toolkit slug: `gmail`, `slack`, `linear`, `notion`, `googlecalendar`… */
  toolkit: string;
  /** Composio's status: `ACTIVE`, `INITIATED`, `INITIALIZING`, `EXPIRED`, `FAILED`… Only `ACTIVE` works. */
  status: string;
  /** Epoch ms, or null when Composio didn't say. */
  createdAt: number | null;
}

/** An app the settings offer a "Connect" button for. */
export interface ComposioApp {
  slug: string;
  name: string;
  /** It has an `ACTIVE` connection. */
  connected: boolean;
}

/** `GET /api/composio` (localhost, and read-only on the LAN listener): everything the Composio settings show. */
export interface ComposioStatus {
  /** An API key is set. */
  configured: boolean;
  /** Where the key comes from: the settings file, or the `COMPOSIO_API_KEY` env (which then can't be changed from the app). */
  keySource: 'file' | 'env' | null;
  /** The Composio user id connections belong to (one per Shephrd install, made on first use). */
  userId: string;
  /** The featured apps, with whether each is connected. */
  apps: ComposioApp[];
  /** Every connection of `userId`, featured or not. Empty when not configured or Composio couldn't be reached. */
  connections: ComposioConnection[];
  /** Every open Workspace, and whether its Sessions get the Composio tools. Its Workspace agent always has them once a key is set. */
  workspaces: ComposioWorkspace[];
  /** Why the connections couldn't be read (Composio down, a revoked key), or null. Never contains the key. */
  error: string | null;
}

/** A Workspace in the Composio settings. */
export interface ComposioWorkspace {
  id: string;
  name: string;
  /** Its Sessions get the Composio tools (`PUT /api/composio/workspaces/:id`). */
  sessions: boolean;
}

/** `PUT /api/composio/key`. */
export interface ComposioKeyRequest {
  apiKey: string;
}

/** `POST /api/composio/connect`. */
export interface ComposioConnectRequest {
  /** A toolkit slug (`gmail`). */
  toolkit: string;
}

/** `POST /api/composio/connect` → Composio's hosted OAuth page for that app; the Mac opens it in the browser. */
export interface ComposioConnectResponse {
  redirectUrl: string;
}

/** `PUT /api/composio/workspaces/:id`. */
export interface ComposioWorkspaceRequest {
  /** Give this Workspace's Sessions the Composio tools. */
  sessions: boolean;
}
