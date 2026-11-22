#!/usr/bin/env node
/**
 * Keeps checking that Shephrd shows everything herdr runs. Every `--every` seconds (default 60):
 *   1. GET /api/audit: every herdr agent is placed (Workspace agent, Project agent, co-located, Worker) or has a reason;
 *   2. GET /api/agents/:pane/content for every shown agent and Worker: its conversation loads (transcript or terminal);
 *   3. the SSE stream /api/events is connected and delivered a `state` event since the last pass.
 * It prints one line per pass when something changed, and a FAIL line (with details) when a check fails on two passes in a row, so it can
 * run under a monitor that alerts on output. `--once` runs a single pass and exits 0/1. `--json` prints the pass as JSON.
 *
 *   node scripts/watch-coverage.mjs            # forever, 60 s
 *   node scripts/watch-coverage.mjs --once     # CI / verify-live.sh
 */

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const PORT = Number(process.env.SHEPHRD_PORT ?? 4848);
const BASE = `http://127.0.0.1:${PORT}/api`;
const EVERY = Number(opt('every', 60)) * 1000;
const ONCE = flag('once');
const JSON_OUT = flag('json');

const ts = () => new Date().toLocaleTimeString();
const get = async (path) => {
  const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(15_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
};

// ---- SSE liveness ---------------------------------------------------------------------
let sse = { connected: false, lastState: 0, events: 0 };
async function followEvents() {
  for (;;) {
    try {
      const res = await fetch(`${BASE}/events`);
      sse.connected = true;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          sse.events++;
          try {
            if (JSON.parse(line.slice(6)).type === 'state') sse.lastState = Date.now();
          } catch {
            /* a malformed event is itself worth flagging, via the stale-state check */
          }
        }
      }
    } catch {
      /* server down: retried below */
    }
    sse.connected = false;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// ---- One pass ------------------------------------------------------------------------
async function pass() {
  const result = { at: Date.now(), ok: true, failures: [], summary: '' };
  const fail = (msg) => {
    result.ok = false;
    result.failures.push(msg);
  };
  let state, audit;
  try {
    [state, audit] = await Promise.all([get('/state'), get('/audit')]);
  } catch (err) {
    fail(`server unreachable on ${PORT}: ${err.message}`);
    return result;
  }
  if (!state.herdrConnected) fail('server is up but not connected to herdr');
  if (!audit.ok) fail(`audit failed: ${audit.missing.filter((m) => m.reason === 'not-in-model' || m.reason === 'workspace-missing').map((m) => `${m.paneId}(${m.reason})`).join(', ')} ${audit.notes.join(' ')}`);

  const panes = [];
  for (const ws of state.workspaces)
    for (const o of ws.orchestrators) {
      for (const a of o.agents) panes.push({ pane: a.paneId, kind: a.kind, where: `${ws.name} / ${o.name}`, role: o.level });
      for (const w of o.spawned) panes.push({ pane: w.paneId, kind: w.kind, where: `${ws.name} / ${o.name}`, role: 'worker' });
    }
  let transcripts = 0;
  let terminals = 0;
  let pending = 0;
  await Promise.all(
    panes.map(async (p) => {
      try {
        const c = await get(`/agents/${encodeURIComponent(p.pane)}/content`);
        if (c.mode === 'transcript') {
          transcripts++;
          if ((p.kind === 'claude' || p.kind === 'opencode') && c.messages.length === 0) fail(`${p.pane} ${p.kind} (${p.where}): transcript is empty`);
        } else {
          terminals++;
          // The server knows why (audit.transcripts): `pending` is a session nothing has been sent to yet, not a gap.
          const why = audit.transcripts?.[p.pane];
          if (why === 'pending') pending++;
          else if (p.kind === 'claude' || p.kind === 'opencode') fail(`${p.pane} ${p.kind} (${p.where}): no transcript (${why ?? 'unknown'}), fell back to terminal`);
        }
      } catch (err) {
        fail(`${p.pane} ${p.kind} (${p.where}): content failed: ${err.message}`);
      }
    }),
  );

  if (!ONCE) {
    if (!sse.connected) fail('SSE stream /api/events is not connected');
    else if (sse.lastState && Date.now() - sse.lastState > Math.max(EVERY * 3, 120_000)) fail(`no state event for ${Math.round((Date.now() - sse.lastState) / 1000)} s`);
  }

  const levels = state.workspaces.flatMap((w) => w.orchestrators).reduce((acc, o) => ((acc[o.level] = (acc[o.level] ?? 0) + 1), acc), {});
  const gaps = audit.missing.length ? `, ${audit.missing.length} unattributed (${[...new Set(audit.missing.map((m) => m.reason))].join('/')})` : '';
  result.summary =
    `herdr ${audit.herdr.agents} agents → shown ${audit.shown.agents} + ${audit.shown.workers} workers${gaps} · ` +
    `${state.workspaces.length} workspaces, ${levels.workspace ?? 0} workspace agents, ${levels.project ?? 0} projects · ` +
    `${transcripts} transcripts, ${terminals} terminals${pending ? ` (${pending} not started)` : ''}`;
  return result;
}

// ---- Loop ----------------------------------------------------------------------------
let last = '';
/** Failures from the previous pass. A new agent can fail one pass while its pane starts, so the loop reports a failure only
 * when it shows up twice in a row; `--once` reports everything it sees. */
let previous = new Set();
async function run() {
  const r = await pass();
  if (!ONCE) {
    const now = new Set(r.failures);
    r.failures = r.failures.filter((f) => previous.has(f));
    previous = now;
    r.ok = r.failures.length === 0;
  }
  if (JSON_OUT) console.log(JSON.stringify(r));
  else if (!r.ok) console.log(`[${ts()}] FAIL ${r.summary}\n${r.failures.map((f) => `  - ${f}`).join('\n')}`);
  else if (r.summary !== last || ONCE) console.log(`[${ts()}] OK   ${r.summary}`);
  last = r.ok ? r.summary : '';
  return r.ok;
}

if (ONCE) {
  process.exit((await run()) ? 0 : 1);
} else {
  void followEvents();
  await new Promise((r) => setTimeout(r, 1500));
  for (;;) {
    await run().catch((err) => console.log(`[${ts()}] FAIL watcher error: ${err.message}`));
    await new Promise((r) => setTimeout(r, EVERY));
  }
}
