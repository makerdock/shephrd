/**
 * Composio (composio.dev): any of Composio's 1,800+ apps (Gmail, Slack, Linear, Notion, Google Calendar…) for the
 * Workspace agent and, per Workspace, its Sessions, through Composio's hosted sign-in (OAuth or an API key) and its
 * Sessions MCP server. The API key stays on the server (`COMPOSIO_API_KEY` in its env or `~/.shephrd/.env`, or set
 * from the Mac into `<dataDir>/composio.json`, mode 0600); nothing here ever carries it.
 * See docs/API.md "Composio".
 */

/** An app the user connected (a Composio connected account). */
export interface ComposioConnection {
  id: string;
  /** Composio's toolkit slug: `gmail`, `slack`, `linear`, `notion`, `googlecalendar`… */
  toolkit: string;
  /** The app's name (`Gmail`), or the slug when Composio didn't say. */
  name: string;
  /** The app's logo (https), or null. */
  logo: string | null;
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
  /**
   * Where the key comes from: `file` (set in the Mac app), `env` (`COMPOSIO_API_KEY` in the server's environment) or
   * `env-file` (`COMPOSIO_API_KEY=` in `envFile`). Only `file` can be removed from the app.
   */
  keySource: 'file' | 'env' | 'env-file' | null;
  /** The env file the server reads `COMPOSIO_API_KEY` / `COMPOSIO_USER_ID` from (`~/.shephrd/.env`). */
  envFile: string;
  /** The Composio user id connections belong to (one per Shephrd install, made on first use). */
  userId: string;
  /** The featured apps, with whether each is connected. */
  apps: ComposioApp[];
  /** Every connection of `userId` (pending ones too). Empty when not configured or Composio couldn't be reached. */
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

/** One app in Composio's catalog (`GET /api/composio/toolkits`). */
export interface ComposioToolkit {
  /** The toolkit slug to connect with: `gmail`, `github`, `notion_mcp`… */
  slug: string;
  name: string;
  logo: string | null;
  description: string | null;
  /** How Composio signs in to it: `OAUTH2`, `API_KEY`… Empty for no-auth toolkits or ones without managed auth. */
  authSchemes: string[];
  /** Needs no connection at all: its tools work as they are. */
  noAuth: boolean;
  /** The user's connection to it, or null. */
  connection: { id: string; status: string } | null;
}

/** `GET /api/composio/toolkits?search=&cursor=`: one page of the catalog. */
export interface ComposioToolkitPage {
  items: ComposioToolkit[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
  /** Toolkits matching `search` in all. */
  total: number;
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
