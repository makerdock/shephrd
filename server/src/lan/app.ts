import fs from 'node:fs';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { LanDevice, LanMe, LanPairResponse, LanPush, ServerInfo } from '@shephrd/shared';
import { serverIdentity } from '../server-info.ts';
import type { LanDevices } from './devices.ts';
import { RateLimiter, type Pairing } from './pairing.ts';

/**
 * The LAN listener's app: the phone's only way in. It does not use `http/guard.ts` (that guard stays exactly as it is
 * on the localhost listener); it replaces it with stricter rules, in this order:
 *
 * 1. `Host` must be the LAN address the listener is bound to, or one of the `hostnames` the user listed
 *    (`SHEPHRD_REMOTE_HOSTNAMES`, e.g. a MagicDNS name) (no DNS rebinding), and any `Origin` is refused
 *    (the phone app sends none; a web page always does). Preflights are never answered.
 * 2. `POST /lan/pair` is the one route without a token: it trades the Mac's pairing code for a device token,
 *    rate-limited per address and overall. The answer also says which server this is (`ServerInfo`).
 * 3. Everything else, GETs included, needs `Authorization: Bearer <token>` (401 otherwise, before any routing,
 *    so an unpaired caller can't even learn which routes exist).
 * 4. Then the device's scope decides. `phone`: only `LAN_ALLOWLIST` reaches the API router (the same router instance
 *    as the localhost listener, so no state is duplicated); anything else is 404. `full` (a Mac driving a remote
 *    server): every `/api` route, the `/api/lan` management router included, except `isDeniedForFull` (403). Every
 *    full-scope request that is not GET/HEAD is first appended to the audit log (device, method, path, time; never the
 *    body, the query or a token); if that write fails the request is refused.
 */

export type AllowedRoute = { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; pattern: RegExp };

const seg = '[^/]+';
const route = (method: AllowedRoute['method'], path: string): AllowedRoute => ({
  method,
  path,
  // Case-sensitive and exact (an optional trailing slash at most): Express routes case-insensitively, so a looser
  // match here could let `/api/PA/messages` through to a route that isn't listed.
  pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/g, seg)}/?$`),
});

/**
 * A route and every file under it (`/api/artifacts/:id/*`): one or more plain segments, never `.`/`..`, a dotfile, or an
 * encoded `.`, `/` or `\\` that could be decoded into one. The route still resolves the file inside the artifact's folder.
 */
const subtree = (method: 'GET', path: string): AllowedRoute => ({
  method,
  path: `${path}/*`,
  pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/g, seg)}(?:/(?!\\.)(?:(?!%2[eEfF]|%5[cC])[^/\\\\])+)+/?$`),
});

/**
 * The routes a paired phone can use: read Workspaces, Sessions and plans, read and write the Workspace agent chat, stop
 * the Workspace agent's current turn (`/agent/interrupt`: that and no other agent's, the Supervisor's included), and
 * attach images to that chat (`/uploads`: an image or text file into the data dir, nothing else), open a Workspace on an existing repo under home (list the reopenable ones, open one; workspaces/open.ts checks the
 * path), browse the `gh` login's repos and clone one (`/github/*`), read one Workspace's "Needs you" feed (the Mac's card; scoped to that Workspace's id, 404 for an unknown one),
 * list and view HTML artifacts (read-only) and run one of an artifact's quick actions (by index), and read the projects' standups (the Overview page; read-only, each
 * Workspace's card built from its own facts).
 * view the QA media on cards and in chat (`/api/media`, read-only: image and video files under the data dir or a
 * `/tmp/claude-*` scratch dir, and images under the Session worktree and screenshot roots), and decide on a delivered plan/ops/answer card (`/attention/outcome`: what a reply in chat would do, but exact).
 * Register this device's APNs token and mute its pushes (`/lan/push`: answered here, about the calling device only), and
 * revoke its own token (`DELETE /lan/me`: the same, no id in the request, so a device can only ever revoke itself).
 * Ideas: list, read and start them, attach images, view their images and Markdown, and talk to an idea's planning agent;
 * read and answer the idea checklist's cards, and start its next item.
 * Read and message a Session's own Lead agent (its chat, opened from the todo list), and read a closed one's transcript.
 * Read the Agent tools (MCP servers and skills: the inventory, a Workspace's policy, one agent's, the skills-link plan); never change them.
 * Answer a Session's hook-captured prompt (`/prompts/:id/answer`: AskUserQuestion or a permission, by id, while it waits).
 * Answer a terminal prompt a stuck agent is waiting on (`/screen-prompts/:id/answer`: a menu option, y/n or a reply, by the
 * card's prompt id, while that prompt is still on screen).
 * Paste an API key an agent asked for (`/secrets/:id/answer`: by id, while it waits, into the file it already names), or
 * upload the file it asked for (`/secrets/:id/file`: same id check, 1 MB, the card's extensions).
 * The Settings page (`/settings/phone`): read and change the harness, model and Instabox switch and caps; never a key,
 * token, endpoint URL or Instabox sign-in.
 * Start, read, use, resume (after a dropped socket) and end a voice call with a Workspace's agent (`/calls`, `/calls/:id`,
 * `/calls/:id/tool`, `/calls/:id/resume`, `/calls/:id/end`).
 * Read the cross-Workspace Needs-you summary the widgets show (`/attention/summary`: counts and short redacted titles).
 * Squash-merge a card's PR after an explicit confirm on the phone (`/attention/merge`: that card's PR only, gated like
 * the Mac's). Re-read a card's PR when it comes into view (`/attention/pr-status`), ask its Session to fix
 * conflicts or checks (`/attention/fix`, reopening a closed one), and dismiss a merged or closed PR's card or an
 * agent's informational feedback card (`/attention/pr-dismiss`). Snooze a card or bring it back (`/attention/snooze`, `/attention/unsnooze`, and the
 * snoozed list). Nothing else here merges, and nothing discards or spawns: the feed's general Dismiss, and
 * raw keys to a pane (`/agents/:paneId/keys`, `/agents/:paneId/prompt/answer`), stay on the Mac. (An approved plan or a finished ops task then closes the way any delivered
 * Session does: reversibly, never with unsaved work.)
 */
export const LAN_ALLOWLIST: readonly AllowedRoute[] = [
  route('GET', '/api/state'),
  route('GET', '/api/events'),
  route('GET', '/api/workspaces/:id/agent'),
  // A reminder's or routine's run log (read-only); snoozing and cancelling them stay on the Mac.
  route('GET', '/api/workspaces/:id/scheduler/:kind/:itemId/runs'),
  route('POST', '/api/workspaces/:id/agent/messages'),
  // Stop: ends that Workspace agent's current turn, as the Mac's button. It reads nothing from the body, does nothing when
  // the agent is idle, and answers 404 for an unknown Workspace. Its approvals, and every other agent's interrupt, are not here.
  route('POST', '/api/workspaces/:id/agent/interrupt'),
  // An image for the next message: raw bytes, png/jpeg/heic/webp only, 15 MB, rate-limited, stored under the data dir
  // with its metadata removed (uploads/uploads.ts); or UTF-8 text/plain under the same limits, stored as a .txt. It writes one new file there and nothing else.
  route('POST', '/api/workspaces/:id/uploads'),
  // The Supervisor's chat (Overview): read it, send it a message, attach an image to one (same upload limits as the
  // Workspace agent's, applied by the router). Exactly these three: no interrupt, approval, settings or tools.
  route('GET', '/api/supervisor'),
  route('POST', '/api/supervisor/messages'),
  route('POST', '/api/supervisor/uploads'),
  route('GET', '/api/orchestrators/:id/plan'),
  // A Session's own chat (tapping a todo): its Lead's transcript and a message to it, scoped to a Session/Project tab's
  // Lead pane (session-chat.ts): no raw pane id, Worker, close or keys. A closed Session's transcript is read-only;
  // reopening one stays a request to the Workspace agent.
  route('GET', '/api/sessions/:id/chat'),
  route('POST', '/api/sessions/:id/messages'),
  route('GET', '/api/closed-sessions/:id/content'),
  route('GET', '/api/workspaces/:id/logo'),
  // HTML artifacts: the list and the pages (served under ARTIFACT_CSP; the phone's viewer adds the token natively).
  route('GET', '/api/artifacts'),
  route('GET', '/api/artifacts/:id'),
  subtree('GET', '/api/artifacts/:id'),
  // An artifact's quick actions: read them, and run one by index. The body is `{index, version}`, never text: the
  // server sends the action's own prompt to the artifact's owner, so the phone can only replay what the artifact offers.
  // (`/api/public-host/artifacts`, the Mac's Workspace list with comment counts and public links, is full scope only: not here.)
  route('GET', '/api/artifact-actions/:id'),
  route('POST', '/api/artifact-actions/:id'),
  // A plan artifact's own decision (approve / request changes, answers in the note): the plan is found from the artifact id
  // and decided exactly as `/api/attention/outcome` would; only those two choices, only while the plan is a draft.
  route('GET', '/api/artifacts/:id/decision'),
  route('POST', '/api/artifacts/:id/decision'),
  // Design canvases, read-only: the list, a canvas, its versions and its images. Saving, restoring, deleting and uploading
  // stay on localhost until the phone edits canvases (artifacts allow its quick-action and decision writes; canvases need none yet).
  route('GET', '/api/workspaces/:id/canvases'),
  route('GET', '/api/workspaces/:id/canvases/:cid'),
  route('GET', '/api/workspaces/:id/canvases/:cid/versions'),
  route('GET', '/api/workspaces/:id/canvases/:cid/assets/:hash'),
  // Skills, read-only: the registry overview and a Workspace's project skills. Every write stays on localhost.
  route('GET', '/api/skills'),
  route('GET', '/api/workspaces/:id/skills'),
  route('GET', '/api/workspaces/:id/composer-skills'),
  route('GET', '/api/workspaces/:id/taught-skills'),
  route('GET', '/api/workspaces/:id/taught-skills/:name'),
  route('GET', '/api/lan/me'),
  route('GET', '/api/workspaces/known'),
  route('POST', '/api/workspaces'),
  // "Add from GitHub" (github/routes.ts): the owners and repos the server's own `gh` login can list, and clone one by its
  // `owner/repo` name into the code folder (never a URL or a path from the phone: the server builds both) and open it.
  // Signing in stays on the Mac; no token is ever sent.
  route('GET', '/api/github/owners'),
  route('GET', '/api/github/owners/:owner/repos'),
  route('POST', '/api/github/clone'),
  route('GET', '/api/github/clone/:id'),
  route('GET', '/api/workspaces/:id/attention'),
  // Everything waiting across Workspaces in one answer (the widgets): redacted titles only, ETag → 304. Read-only.
  route('GET', '/api/attention/summary'),
  // The Pull requests list of one Workspace (what its Sessions raised, open or merged), read-only.
  route('GET', '/api/workspaces/:id/pull-requests'),
  // The PR viewer's reads (workspace-agent/pr-review.ts): one PR of the Workspace's own repo in full, and its raw diff;
  // a PR outside that repo is refused before `gh` is asked. The number is digits only. Its writes (comments, reviews,
  // resolve, merge) are not here: they post to GitHub as the server's login and type into Sessions, and unlike
  // `/attention/merge` a viewer merge is not held to merge-gate.ts, so they stay on the Mac.
  { method: 'GET', path: '/api/workspaces/:id/pull-requests/:number', pattern: new RegExp(`^/api/workspaces/${seg}/pull-requests/\\d{1,9}/?$`) },
  { method: 'GET', path: '/api/workspaces/:id/pull-requests/:number/diff', pattern: new RegExp(`^/api/workspaces/${seg}/pull-requests/\\d{1,9}/diff/?$`) },
  // The Workspace's combined todo list: every live Session's open todos, PR chips and the Needs-you rows, read-only.
  route('GET', '/api/workspaces/:id/todos'),
  // A delivered plan/ops/answer card's decision (approve / request changes, done / retry, got it): recorded on its
  // request and passed to its Session, as a message would be. Nothing merges, discards or force-closes.
  route('POST', '/api/attention/outcome'),
  // Answer a Session's AskUserQuestion or permission prompt that its hook is holding open (prompts/pending.ts): by id,
  // only while that prompt is still waiting, as option numbers or text. It sends no keys and can't reach any other pane.
  route('POST', '/api/prompts/:id/answer'),
  // Answer a terminal prompt an agent is stuck on, read off its screen (prompts/stuck.ts): by id, only a prompt Shephrd put
  // on a card (a Workspace's Lead or Worker, an idea's agent) and only while that exact prompt is still on screen. The
  // body is an option index or text; the server types that prompt's own answer into that prompt's pane, nothing else.
  route('POST', '/api/screen-prompts/:id/answer'),
  // Save or cancel an agent's `request_secret` (secrets/requests.ts): by id, only while that request is open, into the env
  // file the request already names (the body has no path). The value is written and never sent back or logged.
  route('POST', '/api/secrets/:id/answer'),
  // The same request's file upload (raw bytes, at most 1 MB, only the extensions the card names): written to the data dir's secrets/ at mode 600.
  route('POST', '/api/secrets/:id/file'),
  // A Needs-you card's Merge, after the phone's explicit confirm tap: the same route the Mac's card uses (no second
  // merge path). It merges only the card's own PR (`url` must match it), in the Workspace's repo, and only when it is
  // open, not a draft, without conflicts and not failing checks (merge-gate.ts). Dismiss, close and discard stay on the Mac.
  route('POST', '/api/attention/merge'),
  // A card with a PR came into view: that card with its PR read again (read-only; at most one `gh pr view` per PR every
  // 15 s however often it is asked, and only for a PR in the Workspace's repo).
  route('GET', '/api/attention/pr-status'),
  // "Fix conflicts" / "Fix checks": the card's own Session is sent a fixed message naming its PR (no free text), or the
  // closed one is reopened (reversible) to receive it. Nothing merges or discards.
  route('POST', '/api/attention/fix'),
  // Dismiss a card whose PR is merged or closed, or an agent's informational feedback (`report`) card, and no other card
  // (the feed's general Dismiss stays on the Mac).
  route('POST', '/api/attention/pr-dismiss'),
  // Snooze a card until a time, or bring it back (reversible: the card returns on its own when its time is up or it
  // changes). Nothing merges, discards or reaches a Session.
  route('POST', '/api/attention/snooze'),
  route('POST', '/api/attention/unsnooze'),
  route('GET', '/api/workspaces/:id/attention/snoozed'),
  // The cards that cleared themselves (merged PRs, ended requests): read-only history.
  route('GET', '/api/workspaces/:id/attention/cleared'),
  // The cards an agent is fixing ("Agents fixing (n)"): read-only.
  route('GET', '/api/workspaces/:id/attention/recovering'),
  route('GET', '/api/standups'),
  // The Overview's Slack summary (slack/): read-only on Slack's side either way. Refresh reads Slack again (at most once a
  // minute, Composio's read tools only); it never posts, reacts or marks anything read.
  route('GET', '/api/slack-summary'),
  route('POST', '/api/slack-summary/refresh'),
  // Its long-press menu: "Work on it" opens a ledger request and messages that Workspace's agent (the same as the
  // allowlisted `/agent/messages`); Dismiss hides an item. Neither touches Slack.
  route('POST', '/api/slack-summary/items/:id/work'),
  route('POST', '/api/slack-summary/items/:id/dismiss'),
  // Composio (composio/): the connected apps and the catalog (read-only), and a sign-in link for one app, which the
  // phone opens in Safari. A link changes nothing until the user signs in on Composio's page. No key, no disconnect, no
  // switches: those stay on the Mac.
  route('GET', '/api/composio'),
  route('GET', '/api/composio/toolkits'),
  route('POST', '/api/composio/connect'),
  // Agent tools (capabilities/routes.ts), read-only: the MCP/skill inventory (names only, never a value), a Workspace's
  // policy, what one agent has, and the skills-link plan. Changing the policy and linking or unlinking skills are not
  // here: they need a full-scope device (or the Mac).
  route('GET', '/api/capabilities'),
  route('GET', '/api/workspaces/:id/capabilities'),
  route('GET', '/api/agents/:paneId/capabilities'),
  route('GET', '/api/capabilities/skills-link'),
  // QA media on cards and inline in chat (read-only): only image/video files under the data dir or /tmp/claude-*, and images
  // under the Session worktree and screenshot roots (media.ts).
  route('GET', '/api/media'),
  // Which server this is (`ServerInfo`, read-only): the phone tells its connections apart by `id`.
  route('GET', '/api/server'),
  // The primary harness settings (settings.ts): which kind a new agent starts on by default. Picking one changes what a
  // later start launches; it starts nothing itself.
  route('GET', '/api/settings'),
  route('PUT', '/api/settings'),
  // The phone's Settings page (phone-settings.ts): a secret-free projection of the harness, model and Instabox settings.
  // Read: the primary harness, the Workspace agent's harness and model, Claude's endpoint host and model, eve's default
  // model, Instabox's switch and caps; keys, tokens and Instabox Secrets only as set / not set, no sign-in code or account.
  // Write: only those choices, each validated (known harnesses, the model-id grammar, the caps' ranges, no unknown
  // field). No endpoint URL, token, Secret or Instabox sign-in: `/api/orchestrator/*` and `/api/instabox*` stay off this list.
  route('GET', '/api/settings/phone'),
  // Keys & secrets (secrets/keys-routes.ts), read-only: each key's name, what uses it, where it lives, set or not and
  // when it changed, and the paired devices. No hint, no value, and no set, remove or revoke: those need the Mac.
  route('GET', '/api/keys/phone'),
  route('PUT', '/api/settings/phone'),
  // Voice calls with a Workspace's agent (calls/): start one (the reply carries a short-lived OpenAI client secret for
  // that call only, never the API key), read it, run one of its tools, end it. The tools do only what this list already
  // allows (a message to a Session or the Workspace agent, a hook-held prompt's answer, an outcome decision); every write
  // needs the user's spoken yes, and merging, closing and pasting keys are not tools.
  route('POST', '/api/calls'),
  route('GET', '/api/calls/:id'),
  route('POST', '/api/calls/:id/tool'),
  // Resume: the phone's socket dropped (a network change); a fresh client secret for the same call, seeded with what
  // was said so far. Same call, same tools, same cap.
  route('POST', '/api/calls/:id/resume'),
  route('POST', '/api/calls/:id/end'),
  // The calling device's push notifications: its APNs token and mute switch. Handled in this app, never by the API router.
  route('POST', '/api/lan/push'),
  // The calling device revokes its own token ("Revoke and forget" on the phone). Handled in this app, never by the API router.
  route('DELETE', '/api/lan/me'),
  // Ideas (ideas/routes.ts): list and read them, start one from a description (a new folder in the ideas folder, made a
  // git repo, and its planning agent tab; never a Workspace), attach an image to it (the same checks as `/uploads`), read
  // an idea's images and Markdown (inside its folder only: no `..`, dotfiles or symlinks out), start or restart its
  // planning agent, and read and message that agent (scoped to the idea's own pane: no raw pane id).
  route('GET', '/api/ideas'),
  route('POST', '/api/ideas'),
  route('POST', '/api/ideas/uploads'),
  route('GET', '/api/ideas/:id'),
  // Note ideas (ideas/notes.ts, #96): jot one, edit or delete a note (never a folder), start its checklist.
  route('POST', '/api/ideas/notes'),
  route('PATCH', '/api/ideas/:id'),
  route('DELETE', '/api/ideas/:id'),
  route('POST', '/api/ideas/:id/start'),
  subtree('GET', '/api/ideas/:id/files'),
  route('POST', '/api/ideas/:id/agent'),
  route('GET', '/api/ideas/:id/chat'),
  route('POST', '/api/ideas/:id/messages'),
  // The idea checklist (ideas/pipeline.ts): read the idea cards, answer one (`{item, choice, note?}`: a choice from a
  // fixed list, checked against the item's state; a note goes to that idea's own agent), and start the next item.
  // Nothing here reaches outside the idea's folder or another idea's agents.
  route('GET', '/api/attention/ideas'),
  // The load guard (system/), read-only: how loaded the Mac is, and its report-only disk / simulator cards. Pause all
  // and Resume all type into every agent, so they stay on the Mac (loopback) only.
  route('GET', '/api/system/load'),
  route('GET', '/api/attention/system'),
  // The Machines page (machines/), read-only: this server, paired devices, cloud boxes and NoMac. Revoking a device
  // stays on the Mac (`/api/lan` management); nothing here starts, stops or deletes a machine.
  route('GET', '/api/machines'),
  // The local-agent limit's queue (system/slots.ts): read it, cancel a queued launch, or move one to a cloud box. The limit itself
  // (`PUT /api/system/slots/limit`) stays on the Mac.
  route('GET', '/api/system/slots'),
  route('POST', '/api/system/slots/cancel'),
  route('POST', '/api/system/slots/move-to-cloud'),
  route('POST', '/api/ideas/:id/answer'),
  route('POST', '/api/ideas/:id/pipeline'),
  // Renaming (ideas/rename.ts): the display name only (IDEA.md's title, the tab labels); never a folder. A suggestion
  // is one cheap-model turn and saves nothing.
  route('POST', '/api/ideas/:id/rename'),
  route('POST', '/api/ideas/:id/suggest-name'),
  // Archiving (ideas/archive.ts): hide an idea or bring it back. Only a flag in the store; its folder is never touched.
  route('POST', '/api/ideas/:id/archive'),
  // Graduation (ideas/graduate.ts): where a finished idea (every item done) would move, and graduating it. It moves only that idea's folder,
  // to a free `<slug>` in the projects folder (real-path checked, inside home), and opens a Workspace there with the
  // same checks as `POST /api/workspaces`; the GitHub repo waits on a card, never made here.
  route('GET', '/api/ideas/:id/graduate'),
  route('POST', '/api/ideas/:id/graduate'),
];

export function isAllowed(method: string, path: string): boolean {
  return LAN_ALLOWLIST.some((r) => r.method === method && r.pattern.test(path));
}

/**
 * How Express could read a path, for the full scope's denylist: decoded, lower case (Express routes
 * case-insensitively), repeated slashes collapsed and trailing ones dropped. A path that can't be decoded is null.
 */
function canonicalPath(path: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(path);
  } catch {
    return null;
  }
  return p.toLowerCase().replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
}

/**
 * The full scope's denylist: anything that changes the listener's own settings. Today that is `PUT /api/lan`, which
 * turns the LAN listener off (or on): a remote caller must not switch off its own access. Every other write to
 * `/api/lan` itself is refused as well, so a settings route added there later starts out denied. Matches
 * case-insensitively (and refuses a path that can't be decoded), so `/api/LAN/` can't slip past it.
 */
export function isDeniedForFull(method: string, path: string): boolean {
  const p = canonicalPath(path);
  if (p == null) return true;
  return p === '/api/lan' && method !== 'GET' && method !== 'HEAD';
}

/** Any `/api` path, matched the way Express mounts `/api` (case-insensitively). */
const API_PATH = /^\/api(?:\/|$)/i;

function hostname(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  return hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0]!;
}

export type LanApp = {
  app: express.Express;
  /** Ends every open response (the SSE stream) of a revoked device. */
  endDevice(id: string): void;
};

export function createLanApp(opts: {
  /** The API router, mounted at `/api` behind the allowlist. */
  api: RequestHandler;
  /** The `/api/lan` management router (`lanRouter`), served to full-scope devices only. */
  manage?: RequestHandler;
  /** Append-only JSONL log of full-scope writes (`<dataDir>/remote-audit.jsonl`). No log, no full-scope writes. */
  auditFile?: string;
  devices: LanDevices;
  pairing: Pairing;
  /** The hostname the phone must use (the bound LAN IP). */
  host: () => string | null;
  /** Extra DNS names that also pass the Host check (lowercase; compared case-insensitively). Only while `host` is set. */
  hostnames?: () => readonly string[];
  /** This server's identity, returned with every pairing (`serverIdentity()` when not given). */
  server?: () => ServerInfo;
  /** An APNs key is configured on the Mac (notify/apns.ts). */
  pushConfigured?: () => boolean;
  now?: () => number;
}): LanApp {
  const { devices, pairing } = opts;
  const now = opts.now ?? Date.now;
  const server = opts.server ?? (() => serverIdentity().current());
  const perAddress = new RateLimiter(5, 60_000, now);
  const overall = new RateLimiter(20, 60_000, now);
  const open = new Map<string, Set<Response>>();

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const host = opts.host();
    const name = hostname(req.headers.host);
    // The IP exactly; a listed DNS name case-insensitively (a trailing dot is the same name).
    const listed = () => (opts.hostnames?.() ?? []).includes(name.toLowerCase().replace(/\.$/, ''));
    if (!host || (name !== host && !listed())) return void res.status(403).json({ error: 'wrong host' });
    if (req.headers.origin) return void res.status(403).json({ error: 'cross-origin request refused' });
    if (req.method === 'OPTIONS') return void res.status(403).end();
    next();
  });

  app.post('/lan/pair', express.json({ limit: '2kb' }), (req, res) => {
    const addr = req.socket.remoteAddress ?? '?';
    if (!perAddress.hit(addr) || !overall.hit('*')) {
      res.setHeader('Retry-After', '60');
      return void res.status(429).json({ error: 'too many pairing attempts; wait a minute' });
    }
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : '';
    const scope = code ? pairing.take(code) : null;
    if (!scope) return void res.status(401).json({ error: 'wrong or expired pairing code' });
    const { device, token } = devices.issue(deviceName, scope);
    const body: LanPairResponse = {
      token,
      deviceId: device.id,
      expiresAt: device.expiresAt,
      scope: device.scope,
      server: server(),
    };
    res.json(body);
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer (\S+)$/.exec(auth);
    const device = m ? devices.verify(m[1]!) : null;
    if (!device) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return void res.status(401).json({ error: 'pair this device first (Shephrd → Settings → Phone)' });
    }
    res.locals.device = device;
    let set = open.get(device.id);
    if (!set) open.set(device.id, (set = new Set()));
    set.add(res);
    res.on('close', () => set!.delete(res));
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const device = res.locals.device as LanDevice;
    if (device.scope !== 'full') {
      if (!isAllowed(req.method, req.path)) return void res.status(404).json({ error: 'not available over Wi-Fi' });
      return next();
    }
    if (!API_PATH.test(req.path)) return void res.status(404).json({ error: 'not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!audit(device, req.method, req.path)) return void res.status(503).json({ error: 'audit log unavailable' });
    }
    if (isDeniedForFull(req.method, req.path)) return void res.status(403).json({ error: 'not available remotely' });
    next();
  });

  /** One JSONL line per full-scope write. Never the body, the query string or the token. False when it can't be written. */
  function audit(d: LanDevice, method: string, path: string): boolean {
    if (!opts.auditFile) return false;
    const line = JSON.stringify({ at: new Date(now()).toISOString(), deviceId: d.id, name: d.name, method, path });
    try {
      fs.appendFileSync(opts.auditFile, line + '\n', { mode: 0o600 });
      return true;
    } catch (err) {
      console.error('[shephrd] LAN: audit log write failed:', (err as Error).message);
      return false;
    }
  }

  app.get('/api/lan/me', (_req, res) => {
    const d = res.locals.device as LanDevice;
    const body: LanMe = { deviceId: d.id, name: d.name, expiresAt: d.expiresAt, scope: d.scope, push: pushOf(d.id) };
    res.json(body);
  });

  // A device revokes only itself: the id comes from its bearer token, never from the request. Registered before the
  // management router, so it works for either scope (full-scope calls are audited above). The token is dead on return.
  app.delete('/api/lan/me', (_req, res) => {
    const d = res.locals.device as LanDevice;
    devices.revoke(d.id);
    // Closing the caller's own streams after the answer is sent: ending now would cut the 204 off. The listener goes on
    // before `end()` so it can't miss the event.
    res.once('finish', () => queueMicrotask(() => endDeviceStreams(d.id)));
    res.status(204).end();
  });

  const pushOf = (id: string): LanPush => ({ ...devices.push(id), configured: opts.pushConfigured?.() ?? false });

  // Only the calling device's own row changes. An APNs token is hex (32 bytes today; Apple says it may grow).
  // Registered before the management router so `/api/lan/push` is answered here for either scope.
  app.post('/api/lan/push', express.json({ limit: '2kb' }), (req, res) => {
    const d = res.locals.device as LanDevice;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const token = b.token;
    if (token !== undefined && token !== null && !(typeof token === 'string' && /^[0-9a-fA-F]{64,200}$/.test(token))) {
      return void res.status(400).json({ error: 'token must be the APNs device token in hex' });
    }
    if (b.environment !== undefined && b.environment !== 'sandbox' && b.environment !== 'production') {
      return void res.status(400).json({ error: 'environment must be sandbox or production' });
    }
    if (b.muted !== undefined && typeof b.muted !== 'boolean') return void res.status(400).json({ error: 'muted must be true or false' });
    devices.setPush(d.id, {
      token: token === undefined ? undefined : token === null ? null : (token as string).toLowerCase(),
      environment: b.environment as 'sandbox' | 'production' | undefined,
      muted: b.muted as boolean | undefined,
    });
    res.json(pushOf(d.id));
  });

  // The management routes (pair a phone, revoke a device, read the status), for full-scope devices only; `PUT /api/lan`
  // never gets here (isDeniedForFull). A phone can't reach `/api/lan` past the allowlist anyway; this is the second lock.
  const manage = opts.manage;
  if (manage) {
    app.use('/api/lan', (req: Request, res: Response, next: NextFunction) =>
      (res.locals.device as LanDevice).scope === 'full' ? manage(req, res, next) : next(),
    );
  }

  app.use('/api', opts.api);

  function endDeviceStreams(id: string) {
    for (const res of open.get(id) ?? []) res.end();
    open.delete(id);
  }

  return { app, endDevice: endDeviceStreams };
}
