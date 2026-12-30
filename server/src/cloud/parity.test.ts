import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';

/**
 * The cloud parity contract (#192): every tool the shephrd plugin lists, and every hook event its `hooks.json` names,
 * works from a cloud box the way it works from a local pane, and a tool or event this suite has no fixture for fails it.
 *
 * - Tools: the real plugin MCP server (`plugins/claude-code/mcp/shephrd-mcp.mjs`) runs as Claude Code runs it in a box
 *   (`SHEPHRD_CLOUD=1`, a temp HOME): `tools/list` is the list, each tool is called, its call line goes into the box
 *   outbox, `CloudBridge` over a `FakeProvider` reads it and runs it through `calls.ts runCall` on loopback to this
 *   server's **real routers** (`apiRouter` + `ideasRouter` behind `localOnly`, mounted as `index.ts` mounts them), and the
 *   reply comes back through the inbox to the plugin. The same tool is then called by the same plugin in local mode
 *   (`HERDR_PANE_ID` = the same pane, straight to the routes) and the two results must have the same shape (or the same
 *   error). Where a local call can't happen (request_secret's value only goes into a box), the documented shape is
 *   asserted instead.
 * - Hook events: each command `hooks.json` lists for the event runs as `sh -c` with that event's sample stdin in cloud
 *   mode; every event must put a `hook` line in the outbox that the bridge delivers to `/api/hooks/claude`, and the
 *   prompt.mjs events must round-trip a card through the inbox (answered through the real `/api/prompts/:id/answer`).
 *
 * A normal run writes no report, so `npm test` leaves the tree clean. The tracked `docs/reports/cloud-parity.{md,html}`
 * regenerate only on purpose: `npm run parity:report -w @shephrd/server` (sets `PARITY_REPORT=1`; written only when they
 * change). Regenerate and commit them when a tool or hook event is added or its row changes.
 *
 * The core side (test app, fake herdr, `CloudBridge` + `runCall`) is `parity-harness.ts` `startParityCore`, which takes
 * the `BoxProvider` (a live run can pass the real one). Only herdr (a fake unix socket speaking its NDJSON protocol) and
 * Instabox (here `FakeProvider`, boxes are temp folders: `fake-box.ts`) are stood in. No real box, no herdr, no port 4848, no live `~/.shephrd`: HOME, the data dir, the ideas
 * folder and the herdr socket all live in one temp dir. The headless Workspace agent never starts: the Workspace has
 * no folder except while a spawn runs (`withRoot`), and `report()` returns early for a Workspace with no folder.
 */

const repo = path.resolve(import.meta.dirname, '../../..');
const pluginRoot = path.join(repo, 'plugins/claude-code');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-parity-')));

// The boxes: temp folders behind one FakeProvider (fake-box.ts imports nothing that reads config).
const { fakeBoxes, newBoxHome } = await import('./fake-box.ts');
const boxes = fakeBoxes();
const provider = boxes.provider;
const opts = (name: string) => ({ name, snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 });
const projectBox = (await provider.create(opts('parity-project'))).id;
const wsBox = (await provider.create(opts('parity-workspace'))).id;
boxes.homes.set(projectBox, newBoxHome(tmp, 'box-project'));
boxes.homes.set(wsBox, newBoxHome(tmp, 'box-workspace'));

// The core side (parity-harness.ts): sets the env, then loads the server; every server import comes after it.
const { startParityCore, PROJECT_PANE, WS_PANE, PROJECT_TAB } = await import('./parity-harness.ts');
const core = await startParityCore({ provider, dir: path.join(tmp, 'core'), boxes: { project: projectBox, workspace: wsBox } });
const { port, macHome, wsRoot, seen, appSeen, appCall, bridge } = core;

const { CLOUD_CALLS, NOT_YET } = await import('./calls.ts');
const { pendingPrompts } = await import('../prompts/pending.ts');
const { secretRequests } = await import('../secrets/requests.ts');
const { BOX_ENV_PATH } = await import('./envwrite.ts');
const { contextJson } = await import('./prework.ts');
const { OUTBOX_PROTOCOL_VERSION } = await import('@shephrd/shared');

// ---- the plugin, as Claude Code runs it -------------------------------------------------------------------------

interface Mcp {
  rpc(method: string, params?: unknown): Promise<any>;
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  child: ChildProcess;
}
const children: ChildProcess[] = [];
function plugin(env: Record<string, string>, cwd: string): Mcp {
  const child = spawn(process.execPath, [path.join(pluginRoot, 'mcp/shephrd-mcp.mjs')], { env: { PATH: process.env.PATH, ...env }, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  child.stderr!.on('data', () => {});
  const lines = readline.createInterface({ input: child.stdout! });
  const waiting = new Map<number, (v: any) => void>();
  lines.on('line', (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
  let n = 0;
  const rpc = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = ++n;
      waiting.set(id, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    rpc,
    child,
    call: async (name, args) => {
      const out = await rpc('tools/call', { name, arguments: args });
      return { text: out.result.content[0].text as string, isError: out.result.isError === true };
    },
  };
}
const inBox = (box: string) => plugin({ HOME: boxes.homes.get(box)!, SHEPHRD_CLOUD: '1' }, boxes.homes.get(box)!);
const local = (pane: string) => plugin({ HOME: macHome, HERDR_PANE_ID: pane, SHEPHRD_PORT: String(port) }, wsRoot);
const mcp = {
  cloud: { project: inBox(projectBox), workspace: inBox(wsBox) },
  local: { project: local(PROJECT_PANE), workspace: local(WS_PANE) },
};

// ---- result shapes ----------------------------------------------------------------------------------------------

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.split('\n')[0]! };
  }
};

/** Where two results differ in shape: key sets and leaf types, recursively; `null` and `[]` match anything. */
function shapeDiff(a: unknown, b: unknown, ignore: string[], at = '$'): string | null {
  if (a === null || b === null || a === undefined || b === undefined) return null;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${at}: array vs ${Array.isArray(a) ? typeof b : typeof a}`;
    return a.length && b.length ? shapeDiff(a[0], b[0], ignore, `${at}[0]`) : null;
  }
  if (typeof a !== typeof b) return `${at}: ${typeof a} vs ${typeof b}`;
  if (typeof a !== 'object') return null;
  const keys = (o: object) => Object.keys(o).filter((k) => !ignore.includes(k) && (o as Record<string, unknown>)[k] !== undefined).sort();
  const ka = keys(a as object);
  const kb = keys(b as object);
  if (ka.join() !== kb.join()) return `${at}: keys [${ka.join(', ')}] vs [${kb.join(', ')}]`;
  for (const k of ka) {
    const d = shapeDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], ignore, `${at}.${k}`);
    if (d) return d;
  }
  return null;
}

/** A route as the report shows it: query dropped, ids generalised. */
const routeOf = (r: string) =>
  r
    .split('?')[0]!
    .replace(/\/rm-[A-Za-z0-9-]+/g, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '/:id')
    .replace(/\/(?:wP|w\w+)%3A\w+/g, '/:pane')
    .replace(/\/ideas\/[^/]+\/graduate/, '/ideas/:id/graduate');

// ---- the fixture table: one entry per tool --------------------------------------------------------------------

type Caller = 'project' | 'workspace';
interface Ctx {
  n: number;
  secret: string;
}
interface Fixture {
  /** Whose box calls it: a Project agent's, or (for the Workspace-only tools) the Workspace agent's. */
  caller: Caller;
  args(ctx: Ctx): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Args for the local call when they must differ (a box path vs inline content). Default: a fresh `args`. */
  localArgs?(ctx: Ctx): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The expected outcome in a box. An error is only parity when the local call gives the same error. */
  expect: 'ok' | { error: RegExp };
  /** `false`: no local call is possible; `check` asserts the documented shape instead. */
  local?: false;
  /** Keys whose presence legitimately differs between the two calls (named in the notes). */
  ignore?: string[];
  /** The Workspace has its folder for this call (spawning needs a checkout to clone from). */
  withRoot?: boolean;
  /** Runs beside the cloud call (answering a card the call waits on). */
  during?(ctx: Ctx): Promise<void>;
  check?(result: any, ctx: Ctx): void;
  /** Undo what a successful call made (both the box's and the local one). */
  cleanup?(result: any): Promise<void>;
  kind?: string;
  note: string;
}

const until = async <T>(f: () => T | null | undefined | Promise<T | null | undefined>, ms = 15_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A reminder made through the real route, for the tools that act on one. */
const reminder = async (ctx: Ctx) => {
  const r = await appCall('POST', '/api/mcp/reminders', { title: `Parity reminder ${++ctx.n}`, task: 'check the suite', when: '3d' }, WS_PANE);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.id ?? r.body.reminder?.id);
};
/** An alignment interview of the Project, started the way the app starts one. */
const alignment = async () => {
  const r = await appCall('POST', '/api/alignments', { orchestratorId: PROJECT_TAB, topic: 'Parity' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.id);
};
/** A box file to publish or attach. */
const boxFile = (rel: string, data: string | Buffer) => {
  const full = path.join(boxes.homes.get(projectBox)!, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const FIXTURES: Record<string, Fixture> = {
  hierarchy: { caller: 'project', args: () => ({}), expect: 'ok', check: (r) => assert.deepEqual([r.you.paneId, r.you.level], [PROJECT_PANE, 'project']), note: 'Scope as the mirror pane: the box is the Project agent.' },
  read_agent: { caller: 'project', args: () => ({ paneId: PROJECT_PANE, lines: 20 }), expect: 'ok', note: 'Its own pane; read through herdr.' },
  watch_agent: {
    caller: 'workspace',
    args: (c) => ({ paneId: PROJECT_PANE, until: ['blocked'], timeoutMin: 5, label: `parity ${++c.n}` }),
    expect: 'ok',
    check: (r) => assert.match(r.watch.id, /^wt_/),
    cleanup: async (r) => void (await fetch(`http://127.0.0.1:${core.port}/api/mcp/watches`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shephrd': '1', 'X-Shephrd-Pane': WS_PANE }, body: JSON.stringify({ action: 'cancel', id: r.watch.id }) })),
    note: 'The Workspace agent watches a cloud Session; persisted, woken through promptPane.',
  },
  message_project: { caller: 'workspace', args: () => ({ orchestrator: PROJECT_TAB, text: 'Parity check: carry on.' }), expect: 'ok', check: (r) => assert.equal(r.delivered, PROJECT_PANE), note: 'Workspace-level caller (Workspace-only tool).' },
  start_project: {
    caller: 'workspace',
    args: (c) => ({ prompt: `Parity child Project ${++c.n}`, label: `Parity child ${c.n}` }),
    expect: 'ok',
    withRoot: true,
    check: (r) => assert.match(r.paneId, /^wP:p\d+$/),
    note: 'Workspace-level caller (403 for a Project caller, locally too: asserted separately). Detached handler.',
  },
  spawn_worker: {
    caller: 'project',
    args: (c) => ({ title: `Parity slice ${++c.n}`, brief: 'Do the parity slice.', runner: 'cloud' }),
    expect: { error: /Cloud Sessions don't start other agents[\s\S]*report_to_workspace/ },
    note: 'Relay Phase 1: the Project caller is a cloud Session, so 403 with the relay text both ways (the allowed path, a local Project agent, is in hierarchy/relay-guard.test.ts; the worker box start in workers.test.ts).',
  },
  close_worker: { caller: 'project', args: () => ({ worker: 'wP:p99' }), expect: { error: /no Worker wP:p99 under you/ }, note: "Same refusal both ways: the fixture's herdr has no Worker (the real close is in worker-control.test.ts)." },
  message_worker: { caller: 'project', args: () => ({ worker: 'wP:p99', text: 'Parity check.' }), expect: { error: /no Worker wP:p99 under you/ }, note: 'Same refusal both ways (delivery is in worker-control.test.ts).' },
  start_idea_from_description: {
    caller: 'project',
    args: (c) => ({ description: 'A parity idea: check every tool from a box.', name: `parity-idea-${++c.n}` }),
    expect: 'ok',
    note: 'Named, so no model call; its planning agent fails to start on the fake herdr (agentError), the same both ways.',
  },
  graduate_idea: { caller: 'project', args: () => ({ id: 'parity-idea-1' }), expect: { error: /HTTP 404/ }, note: 'Same as local (pre-existing 404: the plugin calls a route the server does not mount).' },
  report_plan: { caller: 'project', args: () => ({ title: 'Parity plan', waves: [{ title: 'Wave 1', todos: [{ id: 't1', title: 'Parity', status: 'running' }] }] }), expect: 'ok', check: (r) => assert.equal(r.todos, 1), note: '' },
  todo_list: { caller: 'project', args: () => ({}), expect: 'ok', note: '' },
  todo_add: { caller: 'project', args: (c) => ({ title: `Parity todo ${++c.n}` }), expect: 'ok', check: (r) => assert.equal((r.added as string[]).length, 1), note: '' },
  todo_update: { caller: 'project', args: () => ({ id: 's1', status: 'in_progress', note: 'Parity.' }), expect: 'ok', note: '' },
  todo_decline: { caller: 'project', args: () => ({ id: 's1', reason: 'Parity: not needed.' }), expect: 'ok', note: '' },
  todo_split: { caller: 'project', args: () => ({ id: 's2', titles: ['Parity a', 'Parity b'] }), expect: 'ok', note: 'Fails if the list has no s2: todo_add runs first.' },
  report_to_workspace: {
    caller: 'project',
    args: () => ({ status: 'started', summary: 'Parity suite running.', media: [boxFile('shots/parity.png', PNG)] }),
    localArgs: () => ({ status: 'started', summary: 'Parity suite running.' }),
    expect: 'ok',
    ignore: ['media', 'mediaSkipped', 'warning'],
    check: (r) => assert.equal(r.media, 1, 'the box screenshot was pulled into the media store'),
    note: 'In the box with a media path (pulled from the box); locally without (`media` / `warning` differ by design).',
  },
  submit_feedback: {
    caller: 'project',
    args: () => ({ category: 'failing', title: 'Parity failure loop', details: 'The same step failed three times with the same error.' }),
    expect: 'ok',
    check: (r) => assert.match(r.id, /^fb-/),
    note: 'Stored and handed to the Workspace agent (which never starts here: no folder), the same both ways.',
  },
  answer_question: { caller: 'workspace', args: () => ({ question: 'Is parity checked?', answer: 'Yes, by this suite.' }), expect: 'ok', note: 'Workspace-level caller (Workspace-only tool).' },
  ask_decision: {
    caller: 'workspace',
    args: () => ({ question: 'Ship the parity suite to the root branch today?', choices: [{ label: 'Ship', recommended: true }, { label: 'Wait' }] }),
    localArgs: () => ({ question: 'Which colour should the billing page header use?', choices: [{ label: 'Blue', recommended: true }, { label: 'Green' }] }),
    expect: 'ok',
    note: 'Workspace-level caller (Workspace-only tool). Two unrelated questions, so neither call dedupes into the other’s card.',
  },
  list_open_cards: { caller: 'project', args: () => ({}), expect: 'ok', note: '' },
  resolve_card: { caller: 'workspace', args: () => ({ card: 'feedback:fb-parity', reason: 'Parity check.' }), expect: { error: /No open card feedback:fb-parity/ }, note: 'Workspace-level caller (Workspace-only tool); no such open card, so 404 on both sides.' },
  request_secret: {
    caller: 'project',
    args: () => ({ name: 'PARITY_API_KEY', why: 'The parity suite needs a key.', howTo: '1. Make one.' }),
    expect: 'ok',
    local: false,
    during: async (c) => {
      const req = await until(() => secretRequests.forWorkspace('wP')[0]);
      const r = await appCall('POST', `/api/secrets/${req.id}/answer`, { value: c.secret });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    },
    check: (r, c) => {
      assert.deepEqual(r, { saved: true, name: 'PARITY_API_KEY', path: BOX_ENV_PATH, serverSaved: true, note: 'Saved for all cloud boxes; remove it in Settings → Keys.' });
      const env = fs.readFileSync(path.join(boxes.homes.get(projectBox)!, '.config/shephrd/env'), 'utf8');
      assert.ok(env.includes(`PARITY_API_KEY=${c.secret}`), 'the value is in the box env file');
    },
    kind: 'handler (open → poll → close)',
    note: 'No local twin: for a cloud caller the value only goes into the box. Answered through the SecretRequests API; documented shape `{saved, name, path}` plus `serverSaved` / `note` for a `*_API_KEY` / `*_TOKEN` (also kept on the server).',
  },
  host_cli: {
    caller: 'project',
    args: () => ({ tool: 'railway', args: ['login'] }),
    expect: { error: /cloud Sessions|not available from a box/ },
    note: 'A refused command, so nothing runs on either side (a local Session is told to run the CLI itself; the allowlist, approval and runner are in hostcli/hostcli.test.ts).',
  },
  publish_artifact: {
    caller: 'project',
    args: () => ({ title: 'Parity page', path: boxFile('site/index.html', '<!doctype html><h1>Parity</h1>') }),
    localArgs: () => ({ title: 'Parity page', content: '<!doctype html><h1>Parity</h1>' }),
    expect: 'ok',
    check: (r) => assert.match(r.id ?? r.artifact?.id, /^art-/),
    note: 'In the box by `path` (pulled from the box); locally by `content`.',
  },
  list_artifacts: { caller: 'project', args: () => ({}), expect: 'ok', note: '' },
  read_artifact: { caller: 'project', args: () => ({ id: 'art-000000000000' }), expect: { error: /no such artifact/ }, note: 'No such artifact: a 404 both ways (content and Workspace scope are in artifacts/artifacts.test.ts).' },
  canvas_read: { caller: 'project', args: () => ({ canvasId: 'cnv-000000000000' }), expect: { error: /no such canvas/ }, note: 'No such canvas: a 404 both ways (Workspace scope, caps and fencing are in canvases/resolve.test.ts).' },
  figma_files: { caller: 'project', args: () => ({}), expect: 'ok', note: 'The files linked to the caller\'s Workspace (none here); a key of another Workspace is a 404 both ways (figma/tools.test.ts).' },
  canvas_export: { caller: 'project', args: () => ({ canvasId: 'cnv-000000000000', format: 'svg' }), expect: { error: /no such canvas/ }, note: 'As canvas_read; a PNG export is written to a temp file by the plugin in the box (base64 over the call).' },
  upload_artifact: {
    caller: 'project',
    args: () => ({ path: boxFile('out/parity.zip', 'parity bytes'), purpose: 'Parity' }),
    expect: 'ok',
    check: (r) => assert.match(r.id, /^up-[0-9a-f]{16}$/),
    kind: 'handler (hash, open, read in chunks, complete)',
    note: 'In the box the server pulls the file out in chunks; locally the plugin streams it over HTTP. Same `{id, path, sha256, size}`.',
  },
  attach_release_asset: {
    caller: 'project',
    args: () => ({ artifactId: 'up-0000000000000000', repo: 'acme/app', tag: 'v0.0.0' }),
    expect: { error: /no uploaded file up-0000000000000000 in this Workspace/ },
    note: 'Same refusal both ways (the real attach, the repo scope and gh are in handoff/handoff.test.ts).',
  },
  add_routine: {
    caller: 'project',
    args: () => ({ title: 'Parity routine', question: 'Is the parity suite green?', everyMin: 60 }),
    expect: 'ok',
    // A new routine is due at once and a question check is a model run: cancelled straight away, before the 30 s tick.
    cleanup: async (r) => void (await appCall('POST', `/api/routines/${r.id}/cancel`)),
    note: 'Cancelled right after each call (a question check would run a model at the next tick).',
  },
  add_reminder: { caller: 'workspace', args: (c) => ({ title: `Parity reminder ${++c.n}`, task: 'check the suite', when: '3d' }), expect: 'ok', note: 'Workspace-level caller (reminders are the Workspace agent’s).' },
  list_reminders: { caller: 'workspace', args: () => ({}), expect: 'ok', note: 'Workspace-level caller.' },
  cancel_reminder: { caller: 'workspace', args: async (c) => ({ id: await reminder(c) }), expect: 'ok', note: 'Workspace-level caller; a fresh reminder each way.' },
  snooze_reminder: { caller: 'workspace', args: async (c) => ({ id: await reminder(c), for: '1h' }), expect: 'ok', note: 'Workspace-level caller; a fresh reminder each way.' },
  telemetry_sessions: { caller: 'project', args: () => ({ limit: 5 }), expect: 'ok', note: 'Read-only; scoped to what the caller may read.' },
  telemetry_timeline: { caller: 'project', args: () => ({ session: 'parity-none' }), expect: { error: /No session/ }, note: 'No such session: a 404 both ways (the queries are in telemetry/telemetry.test.ts).' },
  telemetry_actions: { caller: 'project', args: () => ({ search: 'parity', limit: 5 }), expect: 'ok', note: '' },
  telemetry_action: { caller: 'project', args: () => ({ id: 'parity-none:x' }), expect: { error: /No action/ }, note: 'No such action: a 404 both ways.' },
  telemetry_summary: { caller: 'project', args: () => ({ session: 'parity-none' }), expect: { error: /No session/ }, note: 'No such session: a 404 both ways.' },
  telemetry_search: { caller: 'project', args: () => ({ text: 'parity', limit: 5 }), expect: 'ok', note: '' },
  prodwatch_query: { caller: 'project', args: () => ({ anomalyId: 'an-parity', query: 'error', sinceMinutes: 30, limit: 20 }), expect: { error: /No anomaly an-parity/ }, note: 'No such anomaly, so a 404 on both sides (the scope refusals are in prodwatch/query.test.ts).' },
  read_report: { caller: 'workspace', args: () => ({ id: 'req_parity-none' }), expect: { error: /No delivered report/ }, note: 'Workspace-level caller; no such report, a 404 both ways (the lookup is in workspace-agent/read-report.test.ts).' },
  recall: { caller: 'project', args: () => ({ query: 'parity', limit: 3 }), expect: 'ok', note: '' },
  pr_list: { caller: 'project', args: () => ({ state: 'open', checks: 'failing', limit: 5 }), expect: 'ok', note: 'Reads the Workspace repo through gh; a repo with no GitHub remote answers an empty list.' },
  ask_alignment_question: { caller: 'project', args: async () => ({ alignmentId: await alignment(), text: 'Which tool first?', options: ['hierarchy', 'recall'] }), expect: 'ok', note: 'A fresh interview each way, started as the app starts one.' },
  finish_alignment: { caller: 'project', args: async () => ({ alignmentId: await alignment(), outcome: 'saved' }), expect: 'ok', note: 'A fresh interview each way.' },
  book_meeting: { caller: 'project', args: () => ({ kind: 'review', title: 'Parity review', startsAt: '2030-01-07T10:00:00Z' }), expect: 'ok', note: '' },
  read_playbook: { caller: 'project', args: () => ({ scope: 'global' }), expect: 'ok', note: '' },
  update_playbook: { caller: 'workspace', args: (c) => ({ op: 'append-rule', section: 'Parity', rule: `Parity rule ${++c.n}`, reason: 'the parity suite' }), expect: 'ok', note: 'Workspace-level caller (Workspace-only write).' },
};

// ---- the hook events: one sample stdin per event ------------------------------------------------------------------

const QUESTION = {
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which DB?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'file' }] }] },
};
const EVENTS: Record<string, Record<string, unknown>> = {
  SessionStart: { source: 'startup' },
  UserPromptSubmit: { prompt: 'Run the parity suite.' },
  PreToolUse: QUESTION,
  PostToolUse: { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok' } },
  PostToolUseFailure: { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'Command failed' },
  Notification: { message: 'Claude needs your permission to use Bash' },
  PreCompact: { trigger: 'auto' },
  Stop: { stop_hook_active: false },
  SubagentStop: { stop_hook_active: false },
  PermissionRequest: { tool_name: 'Bash', tool_input: { command: 'npm test' }, permission_suggestions: [] },
};

// ---- the report ---------------------------------------------------------------------------------------------------

interface Row {
  name: string;
  route: string;
  kind: string;
  ok: boolean;
  notes: string;
}
const toolRows: Row[] = [];
const hookRows: Row[] = [];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function writeReport() {
  const all = [...toolRows, ...hookRows];
  const passed = all.filter((r) => r.ok).length;
  const head = `${passed} of ${all.length} green (${toolRows.length} tools from the plugin's \`tools/list\`, ${hookRows.length} hook events from \`hooks/hooks.json\`).`;
  const mdTable = (rows: Row[]) =>
    ['| Name | Route | Kind | Cloud | Notes |', '| --- | --- | --- | --- | --- |', ...rows.map((r) => `| \`${r.name}\` | ${r.route ? `\`${mdCell(r.route)}\`` : ''} | ${mdCell(r.kind)} | ${r.ok ? '✓' : '✗'} | ${mdCell(r.notes)} |`)].join('\n');
  const md = `# Cloud parity\n\nGenerated by \`server/src/cloud/parity.test.ts\` (run \`npm run parity:report -w @shephrd/server\` to regenerate); do not edit by hand.\n\n${head}\n\nA tool is ✓ when, called from a cloud box (plugin with \`SHEPHRD_CLOUD=1\` → outbox → \`CloudBridge\` over \`FakeProvider\` → \`runCall\` on loopback to the real routers → inbox → plugin), it gives the expected outcome **and** the same result shape (or the same error) as the same tool called locally from the same pane. Workspace-only tools are called from a second box tracked as the Workspace agent's pane. A hook event is ✓ when every command \`hooks.json\` lists for it ran in cloud mode, its outbox lines were delivered through the bridge (a \`hook\` line to \`/api/hooks/claude\`; prompt events: the card round-tripped through the inbox), and every route the same commands reach from a local pane was reached from the box too.\n\n## Tools\n\n${mdTable(toolRows)}\n\n## Hook events\n\n${mdTable(hookRows)}\n`;
  const htmlRows = (rows: Row[]) =>
    rows.map((r) => `<tr><td><code>${esc(r.name)}</code></td><td>${r.route ? `<code>${esc(r.route)}</code>` : ''}</td><td>${esc(r.kind)}</td><td class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'}</td><td>${esc(r.notes)}</td></tr>`).join('\n');
  const table = (title: string, rows: Row[]) => `<h2>${title}</h2>\n<table>\n<thead><tr><th>Name</th><th>Route</th><th>Kind</th><th>Cloud</th><th>Notes</th></tr></thead>\n<tbody>\n${htmlRows(rows)}\n</tbody>\n</table>`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cloud parity</title>
<style>
:root { color-scheme: light dark; --bg: #fbfbfa; --fg: #1d1d1f; --muted: #6e6e73; --line: #e3e3e0; --head: #f2f2ef; --ok: #1a7f37; --bad: #cf222e; --code: #efefec; }
@media (prefers-color-scheme: dark) { :root { --bg: #161618; --fg: #ececee; --muted: #9a9aa0; --line: #2c2c30; --head: #1f1f22; --ok: #3fb950; --bad: #f85149; --code: #26262a; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 40px 48px; background: var(--bg); color: var(--fg); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 28px 0 10px; }
p { color: var(--muted); margin: 6px 0; max-width: 980px; }
.sum { color: var(--fg); font-weight: 600; }
table { border-collapse: collapse; width: 100%; max-width: 1280px; }
th, td { text-align: left; vertical-align: top; padding: 7px 10px; border-bottom: 1px solid var(--line); }
th { background: var(--head); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
td:nth-child(4) { font-weight: 700; text-align: center; width: 56px; }
td.ok { color: var(--ok); } td.bad { color: var(--bad); }
code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<h1>Cloud parity</h1>
<p class="sum">${esc(head.replace(/`/g, ''))}</p>
<p>Generated by <code>server/src/cloud/parity.test.ts</code> (regenerate with <code>npm run parity:report -w @shephrd/server</code>). A tool is ✓ when, called from a cloud box through the outbox, the bridge and the real routers, it gives the expected outcome and the same result shape (or the same error) as the same tool called locally from the same pane. Workspace-only tools are called from a second box tracked as the Workspace agent's pane. A hook event is ✓ when every command <code>hooks.json</code> lists for it ran in cloud mode, its outbox lines were delivered through the bridge (a <code>hook</code> line to <code>/api/hooks/claude</code>; prompt events: the card round-tripped through the inbox), and every route the same commands reach from a local pane was reached from the box too.</p>
${table('Tools', toolRows)}
${table('Hook events', hookRows)}
</body>
</html>
`;
  if (process.env.PARITY_REPORT !== '1') return; // opt-in: the tracked report must not change under a plain `npm test`
  const dir = path.join(repo, 'docs/reports');
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of [
    ['cloud-parity.md', md],
    ['cloud-parity.html', html],
  ] as const) {
    const p = path.join(dir, file);
    const old = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (old !== text) fs.writeFileSync(p, text);
  }
}

// ---- the suite ----------------------------------------------------------------------------------------------------

let tools: { name: string }[] = [];
before(async () => {
  for (const m of [...Object.values(mcp.cloud), ...Object.values(mcp.local)]) await m.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'parity', version: '0' } });
  tools = (await mcp.cloud.project.rpc('tools/list', {})).result.tools;
});

after(async () => {
  writeReport();
  for (const c of children) {
    c.stdin?.end();
    c.kill();
  }
  await core.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  // The real routers start timers of their own (the calendar, routines, a Project's delivery wait) that would keep this
  // file's process alive after its last test.
  setTimeout(() => process.exit(), 100).unref?.();
  setTimeout(() => process.exit(), 2000);
});

describe('cloud parity: every tool in tools/list', () => {
  test('every listed tool has a fixture and a cloud path, and every fixture names a listed tool', () => {
    const names = tools.map((t) => t.name);
    assert.ok(names.length > 20, `tools/list returned ${names.length} tools`);
    const missing = names.filter((n) => !Object.hasOwn(FIXTURES, n));
    assert.deepEqual(missing, [], `tools with no parity fixture (add one to FIXTURES in parity.test.ts): ${missing.join(', ')}`);
    const stale = Object.keys(FIXTURES).filter((n) => !names.includes(n));
    assert.deepEqual(stale, [], `fixtures for tools the plugin no longer lists: ${stale.join(', ')}`);
    const noPath = names.filter((n) => !Object.hasOwn(CLOUD_CALLS, n) || NOT_YET.has(n));
    assert.deepEqual(noPath, [], `tools with no cloud path (calls.ts CLOUD_CALLS / NOT_YET): ${noPath.join(', ')}`);
  });

  test('the local plugin lists the same tools', async () => {
    const localNames = (await mcp.local.project.rpc('tools/list', {})).result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(localNames, tools.map((t) => t.name));
  });

  const ctx: Ctx = { n: 0, secret: `parity-${randomBytes(8).toString('hex')}` };
  // Generated per tool at run time: a tool the plugin lists with no fixture gets a failing test of its own too.
  test('each tool from a box: expected outcome, and the same shape as locally', async (t) => {
    for (const { name } of tools) {
      await t.test(name, async () => {
        const fx = FIXTURES[name];
        const row: Row = { name, route: '', kind: '', ok: false, notes: fx?.note ?? 'no fixture' };
        toolRows.push(row);
        assert.ok(fx, `${name}: no parity fixture`);
        const spec = CLOUD_CALLS[name]!;
        row.kind = fx.kind ?? (spec?.handler ? (spec.timeoutMs && spec.timeoutMs > 60_000 ? 'handler (detached)' : 'handler') : spec?.method === 'GET' ? 'request/response' : 'one-way (POST, reply back)');
        if (fx.caller === 'workspace') row.notes = row.notes || 'Workspace-level caller.';
        const pane = fx.caller === 'project' ? PROJECT_PANE : WS_PANE;
        if (fx.withRoot) core.setRoot(true);
        try {
          const before = seen.length;
          const args = await fx.args(ctx);
          const [cloudOut] = await Promise.all([mcp.cloud[fx.caller].call(name, args), fx.during?.(ctx)]);
          const ran = seen.slice(before).filter((s) => s.paneId === pane && !s.route.startsWith('/api/hooks/claude'));
          row.route = [...new Set(ran.map((s) => `${s.method} ${routeOf(s.route)}`))].join(', ');
          assert.ok(ran.length > 0, `${name}: the call reached no route: ${cloudOut.text}`);
          const cloudRes = parse(cloudOut.text);
          if (fx.expect === 'ok') {
            assert.equal(cloudOut.isError, false, `${name} in a box: ${cloudOut.text}`);
            assert.ok(!(cloudRes as { pending?: boolean }).pending, `${name} in a box: no reply in time`);
            fx.check?.(cloudRes, ctx);
            await fx.cleanup?.(cloudRes);
          } else {
            assert.equal(cloudOut.isError, true, `${name} in a box should fail: ${cloudOut.text}`);
            assert.match(cloudOut.text, fx.expect.error);
          }
          assert.doesNotMatch(cloudOut.text, /not yet available in a cloud Session|Unknown tool/, `${name}: no cloud path`);
          if (fx.local !== false) {
            const localOut = await mcp.local[fx.caller].call(name, await (fx.localArgs ?? fx.args)(ctx));
            if (!localOut.isError) await fx.cleanup?.(parse(localOut.text));
            assert.equal(localOut.isError, cloudOut.isError, `${name}: local ${localOut.isError ? 'failed' : 'worked'} (${localOut.text.slice(0, 300)}), the box ${cloudOut.isError ? 'failed' : 'worked'}`);
            if (cloudOut.isError) assert.equal(localOut.text, cloudOut.text, `${name}: a different error locally`);
            else {
              const diff = shapeDiff(cloudRes, parse(localOut.text), fx.ignore ?? []);
              assert.equal(diff, null, `${name}: result shape differs from local at ${diff}\n box:   ${cloudOut.text.slice(0, 400)}\n local: ${localOut.text.slice(0, 400)}`);
            }
          }
          row.ok = true;
        } finally {
          if (fx.withRoot) core.setRoot(false);
        }
      });
    }
  });

  test('start_project from a Project caller is 403 from a box, as it is locally', async () => {
    const args = { prompt: 'Not mine to start', label: 'Nope' };
    const [box, here] = [await mcp.cloud.project.call('start_project', args), await mcp.local.project.call('start_project', args)];
    assert.equal(box.isError, true);
    assert.match(box.text, /Cloud Sessions don't start other agents/);
    assert.equal(box.text, here.text);
    assert.ok(seen.some((s) => s.route === '/api/mcp/projects' && s.paneId === PROJECT_PANE && s.status === 403));
  });
});

describe('cloud parity: every hook event in hooks.json', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks/hooks.json'), 'utf8')).hooks as Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]>;
  const home = boxes.homes.get(projectBox)!;
  fs.writeFileSync(path.join(home, '.shephrd/context.json'), contextJson({ level: 'project', workspace: 'parity', parent: 'wP', skill: 'shephrd-project' }));
  const outboxLines = () =>
    fs
      .readFileSync(path.join(home, '.shephrd/outbox.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  /** A hook command as Claude Code runs it: in the box (cloud mode), or in a local pane straight to the routes. */
  const boxEnv = { HOME: home, SHEPHRD_CLOUD: '1' };
  const paneEnv = { HOME: macHome, HERDR_PANE_ID: PROJECT_PANE, SHEPHRD_PORT: String(port) };
  const run = (command: string, input: unknown, env: Record<string, string>) =>
    new Promise<{ code: number | null; stdout: string; script: string }>((resolve) => {
      const child = spawn('sh', ['-c', command], { env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: pluginRoot, SHEPHRD_PROMPT_WAIT_S: '20', ...env }, cwd: home, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      // A hook that doesn't read its input (`[ "$SHEPHRD_CLOUD" = 1 ] || exit 0`) can exit before the write lands: EPIPE, not a failure.
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
      child.on('exit', (code) => resolve({ code, stdout, script: /hooks\/([\w-]+\.mjs)/.exec(command)?.[1] ?? command }));
    });

  test('every event has a sample input, and every sample names an event hooks.json lists', () => {
    const events = Object.keys(hooksJson);
    assert.deepEqual(events.filter((e) => !Object.hasOwn(EVENTS, e)), [], 'hook events with no parity fixture (add one to EVENTS in parity.test.ts)');
    assert.deepEqual(Object.keys(EVENTS).filter((e) => !events.includes(e)), [], 'fixtures for events hooks.json no longer lists');
  });

  test('each event from a box: an outbox hook line delivered to /api/hooks/claude, prompts through the inbox', async (t) => {
    for (const event of Object.keys(hooksJson)) {
      await t.test(event, async () => {
        const row: Row = { name: event, route: '', kind: 'hook', ok: false, notes: '' };
        hookRows.push(row);
        const sample = EVENTS[event];
        assert.ok(sample, `${event}: no sample input`);
        const input = { session_id: 'parity', hook_event_name: event, cwd: home, ...sample };
        const commands = hooksJson[event]!.filter((g) => !g.matcher || new RegExp(`^(?:${g.matcher})$`).test(String(sample.tool_name ?? ''))).flatMap((g) => g.hooks.filter((h) => h.type === 'command').map((h) => h.command));
        assert.ok(commands.length > 0, `${event}: no command ran`);
        // Hooks fire during a turn: the box is working (after a Stop the bridge only lists an idle box, never reads it,
        // until the Mac sends it something; that is the bridge's design, not a hook path).
        bridge.markWorking(PROJECT_PANE);
        const linesBefore = outboxLines().length;
        const seenBefore = seen.length;
        const prompts = commands.some((c) => c.includes('prompt.mjs'));
        // Claude Code runs an event's hooks side by side; a prompt hook waits on the card, answered here from the app.
        const answer = async () => {
          if (!prompts) return;
          const p = await until(() => pendingPrompts.all().find((x) => x.paneId === PROJECT_PANE));
          const body = p.kind === 'question' ? { answers: p.questions.map((q) => ({ choices: [q.options.at(-1)!.n] })) } : { answers: [{ choices: [p.options.find((o) => o.effect === 'allow')!.n] }] };
          const r = await appCall('POST', `/api/prompts/${p.id}/answer`, body);
          assert.equal(r.status, 200, JSON.stringify(r.body));
        };
        const runAll = async (env: Record<string, string>) => (await Promise.all([Promise.all(commands.map((c) => run(c, input, env))), answer()]))[0];
        const results = await runAll(boxEnv);
        const scripts = [...new Set(results.map((r) => r.script))];
        for (const r of results) assert.equal(r.code, 0, `${event}: ${r.script} exited ${r.code}`);

        const mine = outboxLines().slice(linesBefore);
        assert.ok(mine.length > 0 && mine.every((l) => l.v === OUTBOX_PROTOCOL_VERSION), `${event}: no versioned outbox line`);
        if (scripts.includes('activity.mjs')) {
          assert.ok(mine.some((l) => l.kind === 'hook' && l.body?.event === event), `${event}: no hook line in the outbox`);
          const delivered = await until(() => seen.slice(seenBefore).find((s) => s.route === '/api/hooks/claude' && s.event === event && s.paneId === PROJECT_PANE));
          assert.equal(delivered.status, 200, `${event}: /api/hooks/claude answered ${delivered.status}`);
        }
        if (prompts) assert.ok(mine.some((l) => l.kind === 'call' && l.tool === 'hook_prompt'), `${event}: the prompt hook wrote no hook_prompt call`);
        // Everything that went up was answered 2xx.
        for (const s of seen.slice(seenBefore).filter((x) => x.paneId === PROJECT_PANE)) assert.ok(s.status >= 200 && s.status < 300, `${event}: ${s.method} ${s.route} answered ${s.status}`);
        const routes = [...new Set(seen.slice(seenBefore).filter((s) => s.paneId === PROJECT_PANE).map((s) => `${s.method} ${routeOf(s.route)}`))];
        row.route = routes.join(', ');
        const notes = [`Ran ${scripts.join(', ')}.`];

        // The same commands from a local pane: every route they reach, the box reached too (box-only extras are fine:
        // SessionStart / PreToolUse / PreCompact go upstream only from a box).
        const appBefore = appSeen.length;
        const localResults = await runAll(paneEnv);
        for (const r of localResults) assert.equal(r.code, 0, `${event} locally: ${r.script} exited ${r.code}`);
        const localRoutes = [...new Set(appSeen.slice(appBefore).filter((s) => s.pane === PROJECT_PANE).map((s) => `${s.method} ${routeOf(s.route)}`))];
        // session-start.mjs asks `hierarchy` for the level locally; a box has no Shephrd to ask and reads the same level
        // from ~/.shephrd/context.json (prework, #191), so the output, not the route, is what must match.
        const substituted = scripts.includes('session-start.mjs') ? ['GET /api/mcp/hierarchy'] : [];
        assert.deepEqual(localRoutes.filter((r) => !routes.includes(r) && !substituted.includes(r)), [], `${event}: routes a local pane reaches that the box did not`);
        if (substituted.length) {
          const box = results.find((r) => r.script === 'session-start.mjs')!.stdout;
          assert.deepEqual(JSON.parse(box), JSON.parse(localResults.find((r) => r.script === 'session-start.mjs')!.stdout), `${event}: session-start.mjs prints a different level line than locally`);
          notes.push('Locally it asks GET /api/mcp/hierarchy; the box prints the same level line from context.json.');
        }
        else notes.push(localRoutes.length ? `Local pane reaches the same ${localRoutes.length === routes.length ? 'routes' : `${localRoutes.length} of them (the rest go up from a box only)`}.` : 'A local pane posts nothing for it (box-only upstream).');
        if (prompts) assert.deepEqual(JSON.parse(localResults.find((r) => r.script === 'prompt.mjs')!.stdout), JSON.parse(results.find((r) => r.script === 'prompt.mjs')!.stdout), `${event}: prompt.mjs output differs from local`);

        if (scripts.includes('session-start.mjs')) {
          const out = JSON.parse(results.find((r) => r.script === 'session-start.mjs')!.stdout);
          assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
          assert.match(out.hookSpecificOutput.additionalContext, /you are a Project agent in parity/);
        }
        if (prompts) {
          const out = JSON.parse(results.find((r) => r.script === 'prompt.mjs')!.stdout);
          notes.push('prompt.mjs printed the same decision as locally.');
          assert.ok(routes.includes('POST /api/hooks/claude/prompt') && routes.includes('POST /api/hooks/claude/prompt/:id/poll'), `${event}: the card went up and was polled: ${routes.join(', ')}`);
          if (event === 'PermissionRequest') assert.equal(out.hookSpecificOutput.decision.behavior, 'allow');
          else assert.equal(out.hookSpecificOutput.updatedInput.answers['Which DB?'], 'SQLite');
          notes.push(event === 'PermissionRequest' ? 'Card answered “allow” from the app; the decision came back through the inbox.' : 'AskUserQuestion card answered from the app; the answer came back through the inbox.');
        }
        row.notes = notes.join(' ');
        row.ok = true;
      });
    }
  });
});
