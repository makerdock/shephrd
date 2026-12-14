import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express from 'express';

process.env.SHEPHRD_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'shephrd-telemetry-'));
const { TelemetryStore, cap } = await import('./store.ts');
const q = await import('./query.ts');
const { importAtel } = await import('./atel-import.ts');
const { runCli } = await import('./cli.ts');
const { readTelemetrySettings, writeTelemetrySettings } = await import('./settings.ts');
const { recordHook } = await import('./record.ts');
const { mcpRouter } = await import('../http/mcp-routes.ts');
const { telemetryStore } = await import('./store.ts');

const SECRET = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKE0123';
const T0 = Date.parse('2026-12-10T10:00:00Z');
const fresh = () => new TelemetryStore(path.join(mkdtempSync(path.join(tmpdir(), 'tel-')), 't.sqlite'));
const base = { project: 'shephrd', harness: 'claude', name: 'Telemetry' };
const hook = (s: InstanceType<typeof TelemetryStore>, sessionId: string, event: string, ts: number, extra: Record<string, unknown> = {}) =>
  s.ingest({ ...base, sessionId, event, ts, ...extra } as never);

/** One session: a prompt, a Bash call that finishes, an Edit that fails, a Read that never finishes. */
function seedSession(s: InstanceType<typeof TelemetryStore>, id = 'sess-aaaa', t0 = T0, project = 'shephrd') {
  const h = (event: string, dt: number, extra: Record<string, unknown> = {}) => s.ingest({ ...base, project, sessionId: id, event, ts: t0 + dt, ...extra } as never);
  h('SessionStart', 0);
  h('UserPromptSubmit', 10, { prompt: 'fix the flaky test' });
  h('PreToolUse', 20, { tool: 'Bash', toolUseId: 'tu1', toolInput: { command: 'npm test' } });
  h('PostToolUse', 1520, { tool: 'Bash', toolUseId: 'tu1', toolResponse: { stdout: 'ok' } });
  h('PreToolUse', 1600, { tool: 'Edit', toolUseId: 'tu2', toolInput: { file_path: '/a.ts' } });
  h('PostToolUseFailure', 1700, { tool: 'Edit', toolUseId: 'tu2', toolResponse: 'old_string not found' });
  h('PreToolUse', 1800, { tool: 'Read', toolUseId: 'tu3', toolInput: { file_path: '/b.ts' } });
  h('Stop', 2000);
}

describe('store: pairing tool start and finish into actions', () => {
  it('pairs by tool_use_id with a duration, an error flag and the args and result', () => {
    const s = fresh();
    seedSession(s);
    const { actions } = q.actions(s, {});
    assert.deepEqual(actions.map((a) => [a.tool, a.status, a.durationMs]), [['Read', 'orphaned', null], ['Edit', 'error', 100], ['Bash', 'ok', 1500]]);
    const bash = q.action(s, 'sess-aaaa:tu1', { input: true, output: true });
    assert.equal(bash.summary, 'npm test');
    assert.deepEqual(JSON.parse(bash.input!), { command: 'npm test' });
    assert.equal(JSON.parse(bash.output!).stdout, 'ok');
    assert.equal(q.action(s, 'sess-aaaa:tu2', { output: true }).output, 'old_string not found');
  });

  it('interleaved parallel calls pair by id, not by order', () => {
    const s = fresh();
    hook(s, 's1', 'PreToolUse', T0, { tool: 'Bash', toolUseId: 'a', toolInput: { command: 'one' } });
    hook(s, 's1', 'PreToolUse', T0 + 1, { tool: 'Bash', toolUseId: 'b', toolInput: { command: 'two' } });
    hook(s, 's1', 'PostToolUse', T0 + 50, { tool: 'Bash', toolUseId: 'b', toolResponse: 'two done' });
    hook(s, 's1', 'PostToolUse', T0 + 90, { tool: 'Bash', toolUseId: 'a', toolResponse: 'one done' });
    assert.equal(q.action(s, 's1:a', { output: true }).output, 'one done');
    assert.equal(q.action(s, 's1:b').durationMs, 49);
    assert.equal(q.action(s, 's1:a').durationMs, 90);
  });

  it('a finish with no start is a complete action; without ids the newest open call of that tool is closed', () => {
    const s = fresh();
    hook(s, 's1', 'PostToolUse', T0, { tool: 'Grep', toolUseId: 'late', toolResponse: 'x' });
    assert.equal(q.action(s, 's1:late').status, 'ok');
    hook(s, 's1', 'PreToolUse', T0 + 5, { tool: 'Bash', toolInput: { command: 'ls' } });
    hook(s, 's1', 'PostToolUse', T0 + 9, { tool: 'Bash', toolResponse: 'a' });
    const bash = q.actions(s, { tool: 'bash' }).actions;
    assert.equal(bash.length, 1);
    assert.equal(bash[0]!.status, 'ok');
  });

  it('Stop orphans what never finished; a later prompt reopens the session', () => {
    const s = fresh();
    seedSession(s);
    assert.equal(q.sessions(s)[0]!.endedAt, new Date(T0 + 2000).toISOString());
    hook(s, 'sess-aaaa', 'UserPromptSubmit', T0 + 3000, { prompt: 'again' });
    assert.equal(q.sessions(s)[0]!.endedAt, null);
  });
});

describe('store: what is written', () => {
  it('redacts secrets in args, results and prompts, and caps long text keeping head and tail', () => {
    const s = fresh();
    hook(s, 's1', 'UserPromptSubmit', T0, { prompt: `use ${SECRET} please` });
    hook(s, 's1', 'PreToolUse', T0 + 1, { tool: 'Bash', toolUseId: 'x', toolInput: { command: `GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwx1234 curl -H "Authorization: Bearer ${SECRET}" x` } });
    hook(s, 's1', 'PostToolUse', T0 + 2, { tool: 'Bash', toolUseId: 'x', toolResponse: `HEAD${'z'.repeat(40_000)}TAIL ${SECRET}` });
    const dump = JSON.stringify([...s.db.prepare('SELECT * FROM actions').all(), ...s.db.prepare('SELECT * FROM events').all()]);
    assert.ok(!dump.includes('FAKEFAKEFAKE'), 'no raw secret reaches the database');
    assert.ok(!dump.includes('ghp_abcdefghijklmnop'));
    const out = q.action(s, 's1:x', { output: true, outputLimit: 1_000_000 }).output!;
    assert.ok(out.length < 17_000 && out.startsWith('HEAD') && out.includes('chars cut') && out.includes('TAIL'));
    assert.equal(cap('short', 10), 'short');
  });

  it('a session or action with no session id or project is dropped', () => {
    const s = fresh();
    s.ingest({ event: 'PreToolUse', sessionId: '', project: 'p', tool: 'Bash' });
    s.ingest({ event: 'PreToolUse', sessionId: 's', project: '', tool: 'Bash' });
    assert.equal(q.sessions(s).length, 0);
  });
});

describe('store: retention', () => {
  it('keeps the newest N sessions per project and drops the rest with their events and actions', () => {
    const s = fresh();
    for (let i = 0; i < 5; i++) seedSession(s, `a${i}`, T0 + i * 100_000);
    seedSession(s, 'other0', T0, 'elsewhere');
    const removed = s.prune(T0 + 600_000, { enabled: true, keepSessions: 2, keepDays: 365 });
    assert.equal(removed, 3);
    assert.deepEqual(q.sessions(s, { project: 'shephrd' }).map((x) => x.id), ['a4', 'a3']);
    assert.equal(q.sessions(s, { project: 'elsewhere' }).length, 1);
    assert.equal((s.db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE session_id IN ('a0','a1','a2')`).get() as { n: number }).n, 0);
    assert.equal((s.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE session_id IN ('a0','a1','a2')`).get() as { n: number }).n, 0);
  });

  it('drops sessions older than keepDays', () => {
    const s = fresh();
    seedSession(s, 'old', T0);
    seedSession(s, 'new', T0 + 40 * 86_400_000);
    assert.equal(s.prune(T0 + 41 * 86_400_000, { enabled: true, keepSessions: 100, keepDays: 30 }), 1);
    assert.deepEqual(q.sessions(s).map((x) => x.id), ['new']);
  });
});

describe('queries', () => {
  const s = fresh();
  seedSession(s, 'sess-aaaa', T0);
  seedSession(s, 'sess-bbbb', T0 + 10_000_000);
  seedSession(s, 'sess-zzzz', T0, 'elsewhere');

  it('actions --search finds matching calls across sessions, literal and case-insensitive, newest first', () => {
    const r = q.actions(s, { search: 'NPM test', project: 'shephrd' });
    assert.deepEqual(r.actions.map((a) => a.sessionId), ['sess-bbbb', 'sess-aaaa']);
    assert.equal(q.actions(s, { search: '100%' }).actions.length, 0, 'LIKE wildcards are literal');
    assert.equal(q.actions(s, { errors: true, project: 'shephrd' }).actions.length, 2);
    assert.equal(q.actions(s, { since: T0 + 5_000_000, project: 'shephrd' }).actions.length, 3);
  });

  it('actions paginates with the next cursor', () => {
    const first = q.actions(s, { project: 'shephrd', limit: 4 });
    assert.equal(first.actions.length, 4);
    const rest = q.actions(s, { project: 'shephrd', limit: 4, after: first.next! });
    assert.equal(rest.actions.length, 2);
    assert.equal(rest.next, null);
  });

  it('timeline shows one session end to end, linking starts and finishes by action id', () => {
    const t = q.timeline(s, 'sess-aaa');
    assert.deepEqual(t.entries.map((e) => e.type), ['session_start', 'user_prompt', 'tool_start', 'tool_end', 'tool_start', 'tool_end', 'tool_start', 'session_stop']);
    assert.equal(t.entries[2]!.actionId, 'sess-aaaa:tu1');
    assert.equal(t.entries[3]!.actionId, 'sess-aaaa:tu1');
    assert.equal(t.next, null);
    const page = q.timeline(s, 'sess-aaaa', { limit: 3 });
    assert.equal(page.entries.length, 3);
    assert.equal(q.timeline(s, 'sess-aaaa', { after: page.next! }).entries[0]!.seq, page.next! + 1);
  });

  it('summary counts, times and lists the failures', () => {
    const r = q.summary(s, 'sess-aaaa');
    assert.equal(r.firstPrompt, 'fix the flaky test');
    assert.deepEqual([r.actions, r.errors, r.orphaned], [3, 1, 1]);
    assert.equal(r.slowest[0]!.tool, 'Bash');
    assert.equal(r.failed[0]!.tool, 'Edit');
  });

  it('search covers prompts and tool args/results', () => {
    const hits = q.search(s, 'flaky', { project: 'shephrd' });
    assert.ok(hits.every((h) => h.kind === 'prompt') && hits.length === 2);
    assert.ok(q.search(s, 'old_string', { project: 'shephrd' }).some((h) => h.kind === 'action'));
    assert.throws(() => q.search(s, ' '), /required/);
  });

  it('scope: a project never sees another project, and a prefix shared by two sessions is refused', () => {
    assert.throws(() => q.timeline(s, 'sess-zzzz', { project: 'shephrd' }), /No session/);
    assert.throws(() => q.action(s, 'sess-zzzz:tu1', { project: 'shephrd' }), /No action/);
    assert.throws(() => q.timeline(s, 'sess-'), /several sessions/);
    assert.throws(() => q.parseSince('yesterday'), /neither/);
    assert.equal(q.parseSince('2h', 10_000_000), 10_000_000 - 7_200_000);
  });
});

describe('atel import', () => {
  function atelProject(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'atel-proj-'));
    fs.mkdirSync(path.join(dir, '.atel'));
    const db = new DatabaseSync(path.join(dir, '.atel', 'events.sqlite'));
    // atel's schema (internal/store/store.go, schemaVersion 1), the tables the importer reads.
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, harness TEXT NOT NULL, source_session_id TEXT NOT NULL, harness_version TEXT NOT NULL, adapter_version TEXT NOT NULL, working_directory TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL DEFAULT '', exit_code INTEGER);
      CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, received_at TEXT NOT NULL, session_id TEXT NOT NULL, harness TEXT NOT NULL, source_session_id TEXT NOT NULL, harness_version TEXT NOT NULL, adapter_version TEXT NOT NULL, type TEXT NOT NULL, source_event_id TEXT NOT NULL, source_timestamp TEXT NOT NULL, agent_id TEXT NOT NULL, parent_agent_id TEXT NOT NULL, turn_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, working_directory TEXT NOT NULL, payload BLOB NOT NULL);
    `);
    db.prepare(`INSERT INTO sessions VALUES ('x1','pi','src1','','v1','/w','2026-12-01T10:00:00Z','2026-12-01T10:05:00Z',0)`).run();
    let n = 0;
    const ev = (type: string, at: string, tool: string, call: string, payload: unknown) =>
      db.prepare(`INSERT INTO events (id, received_at, session_id, harness, source_session_id, harness_version, adapter_version, type, source_event_id, source_timestamp, agent_id, parent_agent_id, turn_id, tool_call_id, tool_name, working_directory, payload) VALUES (?, ?, 'x1', 'pi', 'src1', '', 'v1', ?, '', '', '', '', '', ?, ?, '', ?)`).run(`e${++n}`, at, type, call, tool, JSON.stringify(payload));
    ev('user_prompt', '2026-12-01T10:00:01Z', '', '', { text: 'list files' });
    ev('tool_started', '2026-12-01T10:00:02Z', 'bash', 'c1', { args: { command: `ls -la ${SECRET}` } });
    ev('tool_finished', '2026-12-01T10:00:04Z', 'bash', 'c1', { result: 'a b c' });
    ev('model_usage', '2026-12-01T10:00:05Z', '', '', { input: 5 });
    db.close();
    return dir;
  }

  it('ingests sessions, prompts and paired tool calls as harness atel, read-only and idempotent', () => {
    const dir = atelProject();
    const before = fs.statSync(path.join(dir, '.atel', 'events.sqlite')).mtimeMs;
    const s = fresh();
    assert.deepEqual(importAtel(s, dir, 'proj'), { sessions: 1, events: 4, actions: 1 });
    importAtel(s, dir, 'proj');
    const sess = q.sessions(s)[0]!;
    assert.deepEqual([sess.id, sess.harness, sess.name, sess.project, sess.actions], ['atel:x1', 'atel', 'pi', 'proj', 1]);
    const [a] = q.actions(s, { search: 'ls -la' }).actions;
    assert.equal(a!.status, 'ok');
    assert.equal(a!.durationMs, 2000);
    assert.ok(!JSON.stringify(q.action(s, a!.id, { input: true })).includes('FAKEFAKE'));
    assert.equal(q.search(s, 'list files')[0]!.kind, 'prompt');
    assert.equal(q.sessions(s).length, 1, 'a second import replaces, not duplicates');
    assert.equal(fs.statSync(path.join(dir, '.atel', 'events.sqlite')).mtimeMs, before, 'the atel file is untouched');
  });

  it('refuses a missing database or one with a different schema', () => {
    const s = fresh();
    assert.throws(() => importAtel(s, mkdtempSync(path.join(tmpdir(), 'none-')), 'p'), /No atel database/);
    const dir = mkdtempSync(path.join(tmpdir(), 'atel-bad-'));
    fs.mkdirSync(path.join(dir, '.atel'));
    new DatabaseSync(path.join(dir, '.atel', 'events.sqlite')).exec('CREATE TABLE other (x)');
    assert.throws(() => importAtel(s, dir, 'p'), /different schema/);
  });
});

describe('capture and the MCP tools', () => {
  const WS = { id: 'wt1', name: 'telemetry-ws', orchestrators: [] as unknown[] };
  const orch = { id: 'wt1:t1', workspaceId: 'wt1', name: 'Session One', level: 'project', leadPaneId: 'wt1:p1', agents: [{ paneId: 'wt1:p1', handle: 'a' }] };
  const fleet = { orchestratorOf: (p: string) => (p === 'wt1:p1' ? orch : null), workspaceOf: () => WS, refreshNow() {} };
  let server: http.Server;
  let url: string;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/mcp', mcpRouter(fleet as never, {} as never, {} as never));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The hook bodies activity.mjs posts, through the capture glue.
    const post = (event: string, extra: Record<string, unknown>) => recordHook(fleet as never, 'wt1:p1', { event, sessionId: 'live-1', ts: Date.now(), cwd: '/nonexistent', ...extra });
    post('SessionStart', {});
    post('UserPromptSubmit', { promptFull: 'run the build' });
    post('PreToolUse', { tool: 'Bash', toolUseId: 't1', toolInput: JSON.stringify({ command: 'npm run build:unique-marker' }), input: 'npm run build:unique-marker' });
    post('PostToolUse', { tool: 'Bash', toolUseId: 't1', toolResponse: JSON.stringify({ stdout: 'built' }) });
    post('Stop', {});
    // Another Workspace's session must stay invisible.
    telemetryStore().ingest({ event: 'PreToolUse', sessionId: 'foreign', project: 'other-ws', tool: 'Bash', toolUseId: 'f', toolInput: { command: 'npm run build:unique-marker' } });
  });
  after(() => void server.close());

  const tool = async (op: string, body: unknown, pane = 'wt1:p1') => {
    const res = await fetch(`${url}/mcp/telemetry/${op}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shephrd-pane': pane }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  it('a hook becomes a recorded session in the caller\'s project; telemetry_actions finds it, only in its own Workspace', async () => {
    const found = await tool('actions', { search: 'build:unique-marker' });
    assert.equal(found.status, 200);
    assert.deepEqual(found.body.actions.map((a: { sessionId: string; project: string; status: string }) => [a.sessionId, a.project, a.status]), [['live-1', 'telemetry-ws', 'ok']]);
    const detail = await tool('action', { id: found.body.actions[0].id, input: true, output: true });
    assert.equal(JSON.parse(detail.body.output).stdout, 'built');
  });

  it('telemetry_timeline, summary, sessions and search answer; a foreign session is a 404', async () => {
    assert.equal((await tool('sessions', {})).body.sessions[0].id, 'live-1');
    assert.deepEqual((await tool('timeline', { session: 'live' })).body.entries.map((e: { type: string }) => e.type), ['session_start', 'user_prompt', 'tool_start', 'tool_end', 'session_stop']);
    assert.equal((await tool('summary', { session: 'live-1' })).body.firstPrompt, 'run the build');
    assert.equal((await tool('search', { text: 'run the build' })).body.hits[0].kind, 'prompt');
    assert.equal((await tool('timeline', { session: 'foreign' })).status, 404);
    assert.equal((await tool('timeline', {})).status, 400);
    assert.equal((await tool('nope', {})).status, 404);
    assert.equal((await tool('sessions', {}, 'nobody:p9')).status, 403);
  });

  it('capture off: nothing is recorded and the tools say so', async () => {
    writeTelemetrySettings({ enabled: false });
    try {
      assert.equal(recordHook(fleet as never, 'wt1:p1', { event: 'PreToolUse', sessionId: 'off-1', tool: 'Bash', toolUseId: 'o' }), false);
      assert.equal((await tool('sessions', {})).status, 409);
    } finally {
      writeTelemetrySettings({ enabled: true });
    }
    assert.equal(q.sessions(telemetryStore()).filter((x) => x.id === 'off-1').length, 0);
    assert.equal(recordHook(fleet as never, 'unknown:p', { event: 'Stop', sessionId: 'z' }), false, 'a pane outside Shephrd is not recorded');
  });

  it('settings: defaults, patching and the env switch', () => {
    assert.deepEqual(readTelemetrySettings(), { enabled: true, keepSessions: 500, keepDays: 90 });
    assert.equal(writeTelemetrySettings({ keepSessions: 10, keepDays: 7 }).keepSessions, 10);
    process.env.SHEPHRD_TELEMETRY = '0';
    assert.equal(readTelemetrySettings().enabled, false);
    delete process.env.SHEPHRD_TELEMETRY;
    writeTelemetrySettings({ keepSessions: 500, keepDays: 90 });
  });

  it('the CLI reads the same store: actions --search, timeline, --json', () => {
    const lines: string[] = [];
    const run = (...a: string[]) => ((lines.length = 0), runCli(a, (s) => lines.push(s)));
    assert.equal(run('actions', '--search', 'build:unique-marker', '--project', 'telemetry-ws'), 0);
    assert.match(lines.join('\n'), /live-1:t1 .*Bash\s+ok .*npm run build:unique-marker/);
    assert.equal(run('timeline', 'live-1', '--project', 'telemetry-ws'), 0);
    assert.match(lines.join('\n'), /tool_start\s+Bash/);
    assert.equal(run('actions', '--json', '--search', 'build:unique-marker'), 0);
    assert.equal(JSON.parse(lines[0]!).actions.length, 2, 'the CLI is not scoped to a Workspace unless --project says so');
    assert.equal(run('timeline', 'missing'), 4);
    assert.equal(run('bogus'), 2);
  });
});
