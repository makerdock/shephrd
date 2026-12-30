/**
 * The cloud call allowlist: which MCP tools a cloud Session's box may call, and the one fixed local route each runs.
 *
 * A box writes `{id, v, ts, kind: 'call', tool, args}` (`CloudCall`) to its outbox; the bridge (`bridge.ts`) hands it
 * here. The **tool name** picks a `CallSpec`; the spec builds the method, the route and the body from args that pass
 * strict patterns. The box never supplies a route, a method or a header, and a tool that isn't in `CLOUD_CALLS` gets an
 * error reply. The route then runs on loopback as the mirror pane (`X-Shephrd-Pane`), so `guard.ts` and `scope.ts`
 * judge it exactly as they judge the same tool from a local pane.
 *
 * Extension points for later tickets:
 * - `timeoutMs` on a spec: how long the loopback request may take (default `DEFAULT_CALL_TIMEOUT_MS`).
 * - `handler` on a spec: a tool that needs more than one loopback request (request_secret's open-then-poll, a file
 *   pull from the box for publish_artifact or media, spawning a Worker) replaces the single request with its own code.
 *   It gets the same `CallContext` (loopback as the mirror pane, the provider and the box id) and returns a reply body.
 * Tools named in `NOT_YET` answer 501 "not yet available in a cloud Session" until their ticket lands.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type CloudReply, OUTBOX_PROTOCOL_VERSION } from '@shephrd/shared';
import { LIMITS as ARTIFACT_LIMITS } from '../artifacts/store.ts';
import { config } from '../config.ts';
import { MEDIA_TYPES, storeMediaFile } from '../media/media.ts';
import { type CallEntry, OUTBOX_ROUTES } from './outbox.ts';
import type { BoxProvider } from './provider.ts';
import { recordMacLease, recordMacStarter } from '../machines/nomac-macs.ts';
import { grantNomacKey } from './nomac-grant.ts';
import { raiseNomacCapDecision } from './nomac-cap-card.ts';
import { requestSecretCall } from '../secrets/cloud.ts';
import { uploadFromBox } from '../handoff/from-box.ts';
import { PULL_ARTIFACT_MAX_BYTES, PULL_MEDIA_MAX_BYTES, PullError, checkCwd, cloudPullDir, pullPath, safeRel } from './pull.ts';

export type CallMethod = 'GET' | 'POST';

/** One loopback request to this server's own API, as `paneId`. Never throws for an HTTP status; only for no answer. */
export type Loopback = (req: { method: CallMethod; route: string; paneId: string; body?: Record<string, unknown>; timeoutMs?: number }) => Promise<{ status: number; body: unknown }>;

/**
 * The real loopback: `fetch` to 127.0.0.1:`port` with `X-Shephrd: 1` and the pane as `X-Shephrd-Pane`, so the route sees
 * exactly what a local plugin call carries. A non-2xx is an answer, not an exception.
 */
export function httpLoopback(port: () => number): Loopback {
  return async ({ method, route, paneId, body, timeoutMs }) => {
    const res = await fetch(`http://127.0.0.1:${port()}${route}`, {
      method,
      headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), 'X-Shephrd': '1', 'X-Shephrd-Pane': paneId },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(timeoutMs ?? 15_000),
    });
    const json: unknown = await res.json().catch(() => null);
    return { status: res.status, body: json };
  };
}

export interface CallContext {
  paneId: string;
  boxId: string;
  provider: BoxProvider;
  loopback: Loopback;
}

/** What a call produces before it gets its id and version: the reply minus `id` / `v`. */
export type ReplyBody = Omit<CloudReply, 'id' | 'v'>;

export interface CallSpec {
  method: CallMethod;
  /** The full local route (`/api/mcp/...`), built from validated args. Throws `CallArgError` on bad args. */
  route(args: Record<string, unknown>): string;
  /** The POST body; default the args themselves (what the local plugin sends). */
  body?(args: Record<string, unknown>): Record<string, unknown> | undefined;
  timeoutMs?: number;
  /** Replaces the single loopback request (see the header). */
  handler?(args: Record<string, unknown>, ctx: CallContext): Promise<ReplyBody>;
}

/** A refused argument: answered 400 with the message, the route never runs. */
export class CallArgError extends Error {}

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
/** A reply bigger than this (serialized) is replaced by a 413 error reply. */
export const MAX_REPLY_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 2000;

const MCP = '/api/mcp';
const PANE_RE = /^[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,32}$/;
const MAC_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LEASE_KEY_RE = /^[A-Za-z0-9._-]{1,80}$/;
const CANVAS_ID_RE = /^cnv-[0-9a-f]{12}$/;
const FIGMA_KEY_RE = /^[A-Za-z0-9]{10,64}$/;
const ARTIFACT_ID_RE = /^art-[0-9a-f]{12}$/;
const REMINDER_RE = /^rm-[A-Za-z0-9-]{1,40}$/;
const IDEA_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** `nodeIds` (a list, at most 100, each short) and `format` for the canvas tools; the route validates them again. */
function canvasQuery(a: Record<string, unknown>): URLSearchParams {
  const q = new URLSearchParams();
  if (a.nodeIds !== undefined && a.nodeIds !== null) {
    if (!Array.isArray(a.nodeIds) || a.nodeIds.length > 100 || a.nodeIds.some((x) => typeof x !== 'string' || x.length > 64 || x.includes(','))) throw new CallArgError('nodeIds: a list of at most 100 node ids');
    if (a.nodeIds.length) q.set('nodeIds', a.nodeIds.join(','));
  }
  if (a.format !== undefined && a.format !== null) {
    if (a.format !== 'png' && a.format !== 'svg') throw new CallArgError('format: png or svg');
    q.set('format', a.format);
  }
  return q;
}

function str(args: Record<string, unknown>, key: string, re: RegExp, what: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !re.test(v) || /^\.+$/.test(v)) throw new CallArgError(`${key}: not a valid ${what}`);
  return v;
}

/** An optional integer arg, clamped; absent or not a number → undefined. */
function int(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new CallArgError(`${key}: not a number`);
  return Math.min(Math.max(Math.round(n), min), max);
}

/** A loopback answer as a reply body: the result when 2xx, else the route's `error` (capped). */
function answer(res: { status: number; body: unknown }): ReplyBody {
  const ok = res.status >= 200 && res.status < 300;
  if (ok) return { ok, status: res.status, result: res.body };
  const msg = res.body && typeof res.body === 'object' && typeof (res.body as { error?: unknown }).error === 'string' ? (res.body as { error: string }).error : `Shephrd answered HTTP ${res.status}`;
  return { ok: false, status: res.status, error: capError(msg) };
}

/**
 * `publish_artifact` from a box (#189). `content` goes straight to the route. A `path` is the box's: it is pulled
 * (`pull.ts`: realpath'd inside the box home or checkout, `PULL_ARTIFACT_MAX_BYTES` total) into a fresh staging folder
 * under `cloudPullDir`, and the route publishes that folder or file as the mirror pane, so the box path is never
 * resolved on the Mac. The staging folder is removed whatever happens. `id` (republish) passes through.
 */
async function publishFromBox(args: Record<string, unknown>, ctx: CallContext): Promise<ReplyBody> {
  const route = `${MCP}/artifacts`;
  const { cwd: boxCwd, path: boxPath, ...rest } = args;
  const timeoutMs = 60_000;
  if (boxPath === undefined || boxPath === null || boxPath === '') return answer(await ctx.loopback({ method: 'POST', route, paneId: ctx.paneId, body: rest, timeoutMs }));
  if (rest.content !== undefined) throw new CallArgError('give exactly one of path and content');
  let pulled: Awaited<ReturnType<typeof pullPath>>;
  try {
    pulled = await pullPath(ctx.provider, ctx.boxId, boxPath as string, { cwd: checkCwd(boxCwd), maxBytes: PULL_ARTIFACT_MAX_BYTES, maxFiles: ARTIFACT_LIMITS.files });
  } catch (err) {
    if (err instanceof PullError) return { ok: false, status: 422, error: capError(err.message) };
    throw err;
  }
  const stage = path.join(cloudPullDir(config.dataDir), `${Date.now()}-${randomBytes(6).toString('hex')}`);
  try {
    let local: string;
    if (pulled.kind === 'file') {
      const name = safeRel(pulled.name) ?? 'page.html';
      fs.mkdirSync(stage, { recursive: true });
      local = path.join(stage, name);
      fs.writeFileSync(local, pulled.bytes);
    } else {
      local = path.join(stage, safeRel(pulled.name) ?? 'site');
      for (const f of pulled.files) {
        const to = path.join(local, f.rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, f.bytes);
      }
      fs.mkdirSync(local, { recursive: true });
    }
    return answer(await ctx.loopback({ method: 'POST', route, paneId: ctx.paneId, body: { ...rest, path: local }, timeoutMs }));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

const MEDIA_EXTS = Object.keys(MEDIA_TYPES);
const extOf = (p: string) => path.extname(p).toLowerCase();

/**
 * `report_to_workspace` from a box. With no `media` path entries it is the same single POST as before (any `cwd` the
 * plugin sent is dropped). Each media `path` is the box's: it is pulled (one file, an image or video by `MEDIA_TYPES`,
 * `PULL_MEDIA_MAX_BYTES` at most) into the core's content-addressed media store (`storeMediaFile`) and the entry is
 * rewritten to that core-side path, which the report route then accepts as already servable. An entry that can't be
 * pulled is dropped (never forwarded: a box path must not be read on the Mac) and named in `mediaSkipped`.
 */
async function reportFromBox(args: Record<string, unknown>, ctx: CallContext): Promise<ReplyBody> {
  const { cwd: boxCwd, ...body } = args;
  const post = async (b: Record<string, unknown>) => answer(await ctx.loopback({ method: 'POST', route: OUTBOX_ROUTES.report, paneId: ctx.paneId, body: b, timeoutMs: DEFAULT_CALL_TIMEOUT_MS }));
  const list = Array.isArray(body.media) ? body.media.slice(0, 20) : null;
  const hasPath = (x: unknown) => typeof x === 'string' || (!!x && typeof x === 'object' && typeof (x as { path?: unknown }).path === 'string' && !(x as { url?: unknown }).url);
  if (!list || !list.some(hasPath)) return post(body);
  const cwd = checkCwd(boxCwd);
  const media: unknown[] = [];
  const skipped: string[] = [];
  for (const x of list) {
    if (!hasPath(x)) {
      media.push(x);
      continue;
    }
    const entry = (typeof x === 'string' ? { path: x } : { ...(x as Record<string, unknown>) }) as Record<string, unknown>;
    const raw = String(entry.path).slice(0, 1000);
    try {
      if (!MEDIA_TYPES[extOf(raw)]) throw new PullError(`${raw}: not an image or video (${MEDIA_EXTS.join(' ')})`);
      const pulled = await pullPath(ctx.provider, ctx.boxId, raw, {
        cwd,
        maxBytes: PULL_MEDIA_MAX_BYTES,
        maxFiles: 0,
        checkFile: (real) => (MEDIA_TYPES[extOf(real)] ? null : `not an image or video (${MEDIA_EXTS.join(' ')})`),
      });
      if (pulled.kind !== 'file') throw new PullError(`${raw}: a folder; give a file`);
      media.push({ ...entry, path: storeMediaFile(pulled.name, config.dataDir, pulled.bytes) });
    } catch (err) {
      if (!(err instanceof PullError)) throw err;
      skipped.push(capError(err.message));
      // A file that couldn't be pulled still gets its tile, saying so: the card shows "Image not kept: <why>" rather
      // than a picture that silently isn't there (media.ts `readMedia`).
      if (MEDIA_TYPES[extOf(raw)]) {
        const { path: _gone, ...rest } = entry;
        media.push({ ...rest, name: raw.split('/').pop() ?? raw, unsaved: err.message.replace(`${raw}: `, '').slice(0, 200) });
      }
    }
  }
  const out = await post({ ...body, media });
  if (!skipped.length || !out.ok) return skipped.length && !out.ok ? { ...out, error: capError(`${out.error} (media skipped: ${skipped.join('; ')})`) } : out;
  const r = out.result && typeof out.result === 'object' ? (out.result as Record<string, unknown>) : {};
  const earlier = Array.isArray(r.mediaSkipped) ? r.mediaSkipped : [];
  return { ...out, result: { ...r, mediaSkipped: [...skipped, ...earlier] } };
}

/**
 * A POST that starts something slow (a box: create + prework takes minutes), run as a `handler` so it is detached from
 * the bridge's pass and writes its own reply when done. Same mapping as a plain call: 2xx → result, else the route's error.
 */
const SPAWN_TIMEOUT_MS = 15 * 60_000;
function detachedPost(route: string, body: (a: Record<string, unknown>) => Record<string, unknown>): CallSpec {
  return {
    method: 'POST',
    route: () => route,
    body,
    timeoutMs: SPAWN_TIMEOUT_MS,
    handler: async (a, ctx) => {
      return answer(await ctx.loopback({ method: 'POST', route, paneId: ctx.paneId, body: body(a), timeoutMs: SPAWN_TIMEOUT_MS }));
    },
  };
}

/** Only the fields a tool takes, each a string capped at `max`: a box's args never pass through whole. */
const pick = (a: Record<string, unknown>, fields: Record<string, number>) => {
  const out: Record<string, unknown> = {};
  for (const [k, max] of Object.entries(fields)) if (typeof a[k] === 'string') out[k] = (a[k] as string).slice(0, max);
  return out;
};

const withQuery = (route: string, q: URLSearchParams) => (q.size ? `${route}?${q}` : route);
const post = (route: string, extra: Partial<CallSpec> = {}): CallSpec => ({ method: 'POST', route: () => route, ...extra });
const get = (route: string): CallSpec => ({ method: 'GET', route: () => route, body: () => undefined });

const PROMPT = '/api/hooks/claude/prompt';
/** A prompt id is the server's `randomUUID()`. */
const PROMPT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The hook's own wait, as locally (prompt.mjs `waitSeconds`: 5..540; hooks.json gives the hook 600 s). */
const MAX_PROMPT_WAIT_S = 540;
/** The poll route long-polls for `POLL_MS` (20 s); this leaves room for it. */
const PROMPT_POLL_TIMEOUT_MS = 30_000;

/**
 * - `hook_prompt` {inputJson, waitSeconds}: the hook's stdin goes as a JSON **string**, because an AskUserQuestion's
 *   options nest deeper than call args may (`capArgs`); it is parsed here and must be an object.
 * - `hook_prompt_poll` {id}: a handler, so the 20 s long-poll runs beside the box's passes instead of holding up its
 *   hook events and other calls.
 * - `hook_prompt_close` {id}.
 */
function promptCalls(): Record<string, CallSpec> {
  const promptId = (a: Record<string, unknown>) => encodeURIComponent(str(a, 'id', PROMPT_ID_RE, 'prompt id'));
  return {
    hook_prompt: {
      method: 'POST',
      route: () => PROMPT,
      body: (a) => {
        if (typeof a.inputJson !== 'string') throw new CallArgError('inputJson: the hook input as a JSON string');
        let input: unknown;
        try {
          input = JSON.parse(a.inputJson);
        } catch {
          throw new CallArgError('inputJson: not JSON');
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CallArgError('inputJson: not an object');
        const wait = int(a, 'waitSeconds', 5, MAX_PROMPT_WAIT_S) ?? 300;
        return { input, waitSeconds: wait };
      },
    },
    hook_prompt_poll: {
      method: 'POST',
      route: (a) => `${PROMPT}/${promptId(a)}/poll`,
      body: () => ({}),
      timeoutMs: PROMPT_POLL_TIMEOUT_MS,
      async handler(a, ctx) {
        const res = await ctx.loopback({ method: 'POST', route: `${PROMPT}/${promptId(a)}/poll`, paneId: ctx.paneId, body: {}, timeoutMs: PROMPT_POLL_TIMEOUT_MS });
        if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, result: res.body };
        return { ok: false, status: res.status, error: `Shephrd answered HTTP ${res.status}` };
      },
    },
    hook_prompt_close: { method: 'POST', route: (a) => `${PROMPT}/${promptId(a)}/close`, body: () => ({}) },
  };
}

/**
 * The allowlist. Each route is the one the local plugin (`shephrd-mcp.mjs`) calls for the same tool, so a cloud
 * Session gets exactly what a local one gets.
 */
export const CLOUD_CALLS: Record<string, CallSpec> = {
  // Reporting. The box's cwd means nothing on the Mac: `reportFromBox` drops it and uses it only to pull `media` paths.
  report_to_workspace: post(OUTBOX_ROUTES.report, { handler: reportFromBox }),
  report_plan: post(OUTBOX_ROUTES.plan),
  submit_feedback: post(`${MCP}/feedback`),

  // The Session todo list (store/session-todos.ts): the route validates; a box only names the tool.
  todo_list: post(`${MCP}/todos/list`),
  todo_add: post(`${MCP}/todos/add`),
  todo_update: post(`${MCP}/todos/update`),
  todo_decline: post(`${MCP}/todos/decline`),
  todo_split: post(`${MCP}/todos/split`),

  // The box's `nomac` shim after a successful `nomac start` / `attach`: who started the Mac, for the Machines page.
  nomac_started: {
    method: 'POST',
    route: () => '',
    handler: async (a, ctx) => {
      recordMacStarter(str(a, 'mac', MAC_RE, 'NoMac session id'), ctx.paneId, ctx.boxId);
      return { ok: true, status: 200, result: { ok: true } };
    },
  },

  // `mac/scripts/nomac-run.sh` took or released this Session's lease on the shared Mac: who holds it, for the Machines page.
  nomac_lease: {
    method: 'POST',
    route: () => '',
    handler: async (a, ctx) => {
      const action = a.action === 'acquire' || a.action === 'release' ? a.action : null;
      if (!action) throw new CallArgError('action: acquire or release');
      recordMacLease(str(a, 'mac', MAC_RE, 'NoMac session id'), str(a, 'key', LEASE_KEY_RE, 'lease key'), action, ctx.paneId, ctx.boxId);
      return { ok: true, status: 200, result: { ok: true } };
    },
  },

  // A box made over the NoMac daily cap asks again (`nomac-grant.sh`): the key is written into the box, never into the reply.
  nomac_key: {
    method: 'POST',
    route: () => '',
    handler: async (_a, ctx) => {
      const g = await grantNomacKey(ctx.provider, ctx.boxId);
      return { ok: true, status: 200, result: g };
    },
  },

  // Over the NoMac cap: one cap-decision card for the user (never a key request). Raising it re-grants every waiting box.
  nomac_cap_decision: {
    method: 'POST',
    route: () => '',
    handler: async () => ({ ok: true, status: 200, result: await raiseNomacCapDecision() }),
  },

  // Request / response.
  hierarchy: get(`${MCP}/hierarchy`),
  read_agent: {
    method: 'GET',
    route: (a) => {
      const pane = str(a, 'paneId', PANE_RE, 'herdr pane id (e.g. wH:p12)');
      const q = new URLSearchParams();
      const lines = int(a, 'lines', 10, 400);
      if (lines !== undefined) q.set('lines', String(lines));
      return withQuery(`${MCP}/agents/${encodeURIComponent(pane)}`, q);
    },
    body: () => undefined,
  },
  list_open_cards: get(`${MCP}/cards`),
  pr_list: {
    method: 'GET',
    route: (a) => {
      const q = new URLSearchParams();
      for (const k of ['state', 'author', 'checks', 'mergeable', 'ready', 'draft', 'query', 'limit']) {
        const v = a[k];
        if (v === undefined || v === null || v === '') continue;
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new CallArgError(`${k}: not a valid value`);
        q.set(k, String(v).slice(0, 200));
      }
      return withQuery(`${MCP}/prs`, q);
    },
    body: () => undefined,
  },
  resolve_card: post(`${MCP}/cards/resolve`),
  recall: {
    method: 'GET',
    route: (a) => {
      if (typeof a.query !== 'string' || !a.query.trim()) throw new CallArgError('query: required');
      const q = new URLSearchParams({ q: a.query.slice(0, 500) });
      const limit = int(a, 'limit', 1, 50);
      if (limit !== undefined) q.set('limit', String(limit));
      return withQuery(`${MCP}/recall`, q);
    },
    body: () => undefined,
  },
  read_report: {
    method: 'GET',
    route: (a) => {
      if (typeof a.id !== 'string' || !a.id.trim()) throw new CallArgError('id: required');
      return `${MCP}/reports/${encodeURIComponent(a.id.trim().slice(0, 200))}`;
    },
    body: () => undefined,
  },
  read_playbook: {
    method: 'GET',
    route: (a) => {
      const q = new URLSearchParams();
      if (a.scope !== undefined) {
        if (a.scope !== 'global' && a.scope !== 'workspace') throw new CallArgError('scope: global or workspace');
        q.set('scope', a.scope);
      }
      return withQuery(`${MCP}/playbook`, q);
    },
    body: () => undefined,
  },
  publish_artifact: { method: 'POST', route: () => `${MCP}/artifacts`, handler: publishFromBox },
  list_artifacts: {
    method: 'GET',
    route: (a) => withQuery(`${MCP}/artifacts`, new URLSearchParams(a.scope === 'workspace' ? { scope: 'workspace' } : {})),
    body: () => undefined,
  },
  read_artifact: {
    method: 'GET',
    route: (a) => {
      const q = new URLSearchParams();
      if (typeof a.file === 'string' && a.file) q.set('file', a.file.slice(0, 200));
      return withQuery(`${MCP}/artifacts/${encodeURIComponent(str(a, 'id', ARTIFACT_ID_RE, 'artifact id (art-…)'))}`, q);
    },
    body: () => undefined,
  },

  canvas_read: {
    method: 'GET',
    route: (a) => withQuery(`${MCP}/canvases/${str(a, 'canvasId', CANVAS_ID_RE, 'canvas id (cnv-…)')}`, canvasQuery(a)),
    body: () => undefined,
  },
  figma_files: {
    method: 'GET',
    route: (a) => (a.key === undefined || a.key === null || a.key === '' ? `${MCP}/figma/files` : `${MCP}/figma/files/${str(a, 'key', FIGMA_KEY_RE, 'Figma file key')}`),
    body: () => undefined,
  },
  canvas_export: {
    method: 'GET',
    route: (a) => withQuery(`${MCP}/canvases/${str(a, 'canvasId', CANVAS_ID_RE, 'canvas id (cnv-…)')}/export`, canvasQuery(a)),
    body: () => undefined,
  },

  // File hand-off (handoff/): a file in the box streams to the server in chunks (resumable, sha256-checked); the server
  // then attaches it to a Release with its own gh login. Both slow, so detached handlers.
  upload_artifact: { method: 'POST', route: () => `${MCP}/uploads`, timeoutMs: SPAWN_TIMEOUT_MS, handler: uploadFromBox },
  attach_release_asset: detachedPost(`${MCP}/release-assets`, (a) => ({
    ...pick(a, { artifactId: 40, repo: 140, tag: 100 }),
    ...(typeof a.releaseId === 'number' || typeof a.releaseId === 'string' ? { releaseId: a.releaseId } : {}),
    ...(typeof a.clobber === 'boolean' ? { clobber: a.clobber } : {}),
  })),
  list_reminders: get(`${MCP}/reminders`),

  // One-way: the route's real response comes back.
  answer_question: post(`${MCP}/answer`),
  ask_decision: post(`${MCP}/decision`),
  update_playbook: post(`${MCP}/playbook`),
  message_project: post(`${MCP}/message`, { body: (a) => ({ orchestrator: a.orchestrator, text: a.text }) }),
  add_routine: post(`${MCP}/routines`),
  add_reminder: post(`${MCP}/reminders`),
  cancel_reminder: { method: 'POST', route: (a) => `${MCP}/reminders/${encodeURIComponent(str(a, 'id', REMINDER_RE, 'reminder id (rm-…)'))}/cancel`, body: () => undefined },
  snooze_reminder: { method: 'POST', route: (a) => `${MCP}/reminders/${encodeURIComponent(str(a, 'id', REMINDER_RE, 'reminder id (rm-…)'))}/snooze`, body: (a) => ({ for: a.for }) },
  book_meeting: post(`${MCP}/meetings`),
  ask_alignment_question: post(`${MCP}/alignment/question`),
  finish_alignment: post(`${MCP}/alignment/finish`),
  start_idea_from_description: post(`${MCP}/ideas`, { body: (a) => ({ description: a.description, ...(a.name ? { name: a.name } : {}) }) }),
  graduate_idea: { method: 'POST', route: (a) => `${MCP}/ideas/${encodeURIComponent(str(a, 'id', IDEA_RE, 'idea id'))}/graduate`, body: () => ({}) },

  // Session telemetry (telemetry/): read-only queries over the recorded history of the Workspace's Sessions.
  telemetry_sessions: post(`${MCP}/telemetry/sessions`),
  telemetry_timeline: post(`${MCP}/telemetry/timeline`),
  telemetry_actions: post(`${MCP}/telemetry/actions`),
  telemetry_action: post(`${MCP}/telemetry/action`),
  telemetry_summary: post(`${MCP}/telemetry/summary`),
  telemetry_search: post(`${MCP}/telemetry/search`),

  // Prod watch (prodwatch/query.ts): a research Session's read-only, server-proxied look at its anomaly's source.
  prodwatch_query: post(`${MCP}/prodwatch/query`, {
    body: (a) => {
      const out: Record<string, unknown> = pick(a, { anomalyId: 64, query: 200 });
      for (const k of ['sinceMinutes', 'limit']) if (a[k] !== undefined && a[k] !== null) out[k] = int(a, k, 1, 1440);
      return out;
    },
  }),

  // host_cli (hostcli/): the server runs an allowlisted railway / vercel / gh command with its own login and sends the
  // result back. A mutation waits for a Needs-you approval (up to 10 min), so the reply may be slow: a detached handler.
  host_cli: detachedPost(`${MCP}/host-cli`, (a) => ({
    ...pick(a, { tool: 20, cwd: 10 }),
    args: Array.isArray(a.args) ? a.args.slice(0, 41).map((x) => (typeof x === 'string' ? x.slice(0, 501) : x)) : a.args,
  })),

  // Handlers. request_secret (#188): open → poll → close as the mirror pane; the value goes into the box only.
  request_secret: requestSecretCall(),

  // Spawning (#190). The route decides: scope (Workspace agent for start_project, Project agent for spawn_worker), and a
  // caller in a box gets a cloud Session / a sibling Worker box. Over the brief cap the route refuses (400).
  start_project: detachedPost(`${MCP}/projects`, (a) => pick(a, { prompt: 20_001, label: 200, kind: 20 })),
  spawn_worker: detachedPost(`${MCP}/workers`, (a) => pick(a, { title: 200, brief: 20_001, branch: 120, base: 120, runner: 10, todoId: 64 })),

  // Closing and messaging the Workers the caller spawned (hierarchy/worker-control.ts). Fixed routes, scope by the route.
  close_worker: post(`${MCP}/workers/close`, { body: (a) => ({ ...pick(a, { worker: 40 }), discard: a.discard === true }) }),
  message_worker: post(`${MCP}/workers/message`, { body: (a) => pick(a, { worker: 40, text: 20_001 }) }),
  watch_agent: post(`${MCP}/watches`, {
    body: (a) => ({
      ...pick(a, { action: 10, paneId: 40, label: 200, id: 40 }),
      ...(Array.isArray(a.until) ? { until: a.until.filter((u) => typeof u === 'string').slice(0, 4) } : {}),
      ...(typeof a.timeoutMin === 'number' ? { timeoutMin: a.timeoutMin } : {}),
    }),
  }),

  // The prompt hook (plugins/claude-code/hooks/prompt.mjs in a box): AskUserQuestion / PermissionRequest cards, the
  // same three routes the local hook calls (server/src/prompts/routes.ts). Not MCP tools; only the hook calls them.
  ...promptCalls(),
};

/** Tools the box lists but that need more than a plain JSON route; each gets a `handler` in its own ticket. */
export const NOT_YET: ReadonlySet<string> = new Set<string>([]);

const capError = (s: string) => (s.length > MAX_ERROR_CHARS ? `${s.slice(0, MAX_ERROR_CHARS)}…` : s);

/** Run one call entry to its reply. Never throws: every failure is an `ok: false` reply the plugin hands the model. */
export async function runCall(e: CallEntry, ctx: CallContext): Promise<CloudReply> {
  const reply = (b: ReplyBody): CloudReply => capReply({ id: e.id, v: OUTBOX_PROTOCOL_VERSION, ...b });
  if (e.refused) return reply({ ok: false, status: 400, error: capError(e.refused) });
  if (NOT_YET.has(e.tool)) return reply({ ok: false, status: 501, error: `${e.tool} is not yet available in a cloud Session. Ask through report_to_workspace (needs) instead.` });
  const spec = Object.hasOwn(CLOUD_CALLS, e.tool) ? CLOUD_CALLS[e.tool] : undefined;
  if (!spec) return reply({ ok: false, status: 404, error: `Unknown tool ${JSON.stringify(e.tool)}: not one a cloud Session can call` });
  try {
    if (spec.handler) return reply(await spec.handler(e.args, ctx));
    const route = spec.route(e.args);
    const body = spec.body ? spec.body(e.args) : e.args;
    const res = await ctx.loopback({ method: spec.method, route, paneId: ctx.paneId, body: spec.method === 'POST' ? (body ?? {}) : undefined, timeoutMs: spec.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS });
    const ok = res.status >= 200 && res.status < 300;
    if (ok) return reply({ ok, status: res.status, result: res.body });
    const msg = res.body && typeof res.body === 'object' && typeof (res.body as { error?: unknown }).error === 'string' ? (res.body as { error: string }).error : `Shephrd answered HTTP ${res.status}`;
    return reply({ ok: false, status: res.status, error: capError(msg) });
  } catch (err) {
    if (err instanceof CallArgError) return reply({ ok: false, status: 400, error: capError(err.message) });
    return reply({ ok: false, status: 502, error: capError(`Shephrd couldn't run ${e.tool}: ${(err as Error).message}`) });
  }
}

/** An oversize reply becomes a short 413 error, so what is written into the box is always bounded. */
export function capReply(r: CloudReply): CloudReply {
  const size = Buffer.byteLength(JSON.stringify(r));
  if (size <= MAX_REPLY_BYTES) return r;
  return { id: r.id, v: r.v, ok: false, status: 413, error: `The reply was ${Math.round(size / 1024)} KB, over the ${MAX_REPLY_BYTES / 1024} KB a cloud Session can receive; ask for less (fewer lines, a narrower query).` };
}
