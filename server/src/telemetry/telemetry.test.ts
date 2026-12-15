import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
const { runTelemetryOp, telemetryScope } = await import('./api.ts');
const { resolveCaller } = await import('../hierarchy/scope.ts');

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

/** Run the real hook in a box's environment and return the one line it wrote to the outbox. */
function boxHook(input: Record<string, unknown>, env: Record<string, string> = {}, settings?: object): { body: Record<string, any>; line: string } {
  const home = mkdtempSync(path.join(tmpdir(), 'tel-box-'));
  fs.mkdirSync(path.join(home, '.shephrd'), { recursive: true });
  if (settings) fs.writeFileSync(path.join(home, '.shephrd/telemetry.json'), JSON.stringify(settings));
  const script = fileURLToPath(new URL('../../../plugins/claude-code/hooks/activity.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify(input), env: { PATH: process.env.PATH, HOME: home, SHEPHRD_CLOUD: '1', ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const line = fs.readFileSync(path.join(home, '.shephrd/outbox.jsonl'), 'utf8').trim();
  return { line, body: JSON.parse(line).body };
}

describe('from the hook to the database', () => {
  const o = { id: 'wh:t1', workspaceId: 'wh', name: 'Hook', level: 'project', spawned: [], agents: [] };
  const hookFleet = { orchestratorOf: () => o, workspaceOf: () => ({ id: 'wh', name: 'hook-ws' }) };
  /** Pass a hook's body through `recordHook` and return everything the database then holds for that session. */
  const stored = (session: string, bodies: Record<string, any>[]) => {
    for (const b of bodies) assert.equal(recordHook(hookFleet as never, 'wh:p1', b), true);
    const db = telemetryStore().db;
    return JSON.stringify([...db.prepare('SELECT * FROM actions WHERE session_id = ?').all(session), ...db.prepare('SELECT * FROM events WHERE session_id = ?').all(session)]);
  };
  const call = (session: string, tool_response: unknown, tool_input: unknown = { command: 'cat config' }) =>
    boxHook({ hook_event_name: 'PostToolUse', session_id: session, tool_name: 'Bash', tool_use_id: 't', tool_input, tool_response }).body;

  const PASSWORDS = ['hunter2hunter2', 'correcthorse99', 'plainvalue77'];
  const CONFIG = `{"database_password": "hunter2hunter2"}\nDB_PASSWORD="correcthorse99"\npassword: 'plainvalue77'\n`;

  it('quoted passwords in a result too long to keep whole are redacted', () => {
    const body = call('h-long', { stdout: CONFIG + 'some output line\n'.repeat(4000), stderr: '' });
    assert.ok(Buffer.byteLength(body.toolResponse) <= 18_000);
    assert.match(JSON.parse(body.toolResponse).stdout, /chars cut\]$/, 'the strings are cut, the JSON still parses');
    const dump = stored('h-long', [body]);
    for (const p of PASSWORDS) assert.ok(!dump.includes(p), p);
    assert.ok(dump.includes('some output line'));
  });

  it('a password in JSON quoted inside a string is redacted, in args, results and prompts', () => {
    const quoted = JSON.stringify({ line: CONFIG });
    const prompt = boxHook({ hook_event_name: 'UserPromptSubmit', session_id: 'h-quoted', prompt: `use ${quoted}` }).body;
    const dump = stored('h-quoted', [prompt, call('h-quoted', { stdout: quoted }, { command: `curl -d ${JSON.stringify(quoted)} localhost` })]);
    for (const p of PASSWORDS) assert.ok(!dump.includes(p), p);
  });

  it('a token or a private key at the cut never reaches the database in part', () => {
    for (let pad = 17_900; pad < 18_000; pad += 9) {
      const body = call(`h-cut-${pad}`, `${'x'.repeat(40)} ${'y '.repeat((pad - 41) / 2)}${SECRET} ${'z '.repeat(9000)}`);
      assert.ok(!stored(`h-cut-${pad}`, [body]).includes('FAKEFAKE'), `cut at ${pad}`);
    }
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${'MIIFAKEKEYBODY0123456789abcdefghij\n'.repeat(800)}-----END RSA PRIVATE KEY-----`;
    assert.ok(!stored('h-pem', [call('h-pem', { stdout: key })]).includes('MIIFAKEKEYBODY'));
  });

  it('an outbox line stays under the size the server drops, whatever the text', () => {
    for (const text of ['"\\'.repeat(40_000), '\u0001 '.repeat(40_000), '日本語 '.repeat(20_000)]) {
      const { line } = boxHook({ hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash', tool_use_id: 't', tool_input: { command: text }, tool_response: { stdout: text } });
      assert.ok(Buffer.byteLength(line) < 64 * 1024, `${Buffer.byteLength(line)} bytes`);
    }
    const many = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`key${i}`, 'v']));
    assert.match(call('s', many).toolResponse, /not recorded/);
  });

  it('telemetry off: the hook sends none of the full text, by the env or by telemetry.json', () => {
    const input = { hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash', tool_use_id: 't', tool_input: { command: 'ls' }, tool_response: { stdout: 'x' } };
    const keys = ['sessionId', 'cwd', 'toolUseId', 'toolInput', 'toolResponse', 'promptFull'];
    for (const { body } of [boxHook(input, { SHEPHRD_TELEMETRY: '0' }), boxHook(input, {}, { enabled: false })]) {
      assert.equal(body.input, 'ls', 'the live activity line is unchanged');
      for (const k of keys) assert.ok(!(k in body), k);
    }
    assert.ok('toolInput' in boxHook(input, {}, { enabled: true }).body);
  });
});

describe('store: upgrade and late finishes', () => {
  it('a database from before sessions had an owner opens, and keeps its rows', () => {
    const s = fresh();
    seedSession(s, 'kept');
    s.db.exec('DROP INDEX sessions_workspace; ALTER TABLE sessions DROP COLUMN orchestrator; PRAGMA user_version = 1;');
    s.close();
    const again = new TelemetryStore(s.file);
    assert.equal(q.sessions(again)[0]!.id, 'kept');
    assert.equal(q.sessions(again, { orchestrator: 'wt1:t1' }).length, 0, 'no owner: no Session may read it');
  });

  it('a call that finishes after the Stop closes its own action', () => {
    const s = fresh();
    hook(s, 's1', 'PreToolUse', T0, { tool: 'Bash', toolUseId: 'bg', toolInput: { command: 'sleep' } });
    hook(s, 's1', 'Stop', T0 + 10);
    hook(s, 's1', 'PostToolUse', T0 + 50, { tool: 'Bash', toolUseId: 'bg', toolResponse: 'done' });
    assert.deepEqual(q.actions(s, {}).actions.map((a) => [a.status, a.durationMs]), [['ok', 50]]);
  });
});

describe('who may read what', () => {
  const sib = { id: 'wx:t2', workspaceId: 'wx', name: 'Sibling', level: 'project', leadPaneId: 'wx:p2', agents: [{ paneId: 'wx:p2' }], spawned: [] };
  const own = { id: 'wx:t1', workspaceId: 'wx', name: 'Own', level: 'project', leadPaneId: 'wx:p1', agents: [{ paneId: 'wx:p1' }], spawned: [{ paneId: 'wx:w1' }, { paneId: 'wx:w2' }] };
  const boss = { id: 'wx:t0', workspaceId: 'wx', name: 'Agent', level: 'workspace', leadPaneId: 'wx:p0', agents: [{ paneId: 'wx:p0' }], spawned: [] };
  // Another Workspace with the same display name.
  const twin = { id: 'wy:t1', workspaceId: 'wy', name: 'Twin', level: 'project', leadPaneId: 'wy:p1', agents: [{ paneId: 'wy:p1' }], spawned: [] };
  const all = [boss, own, sib, twin];
  const owner = (p: string) => all.find((o) => o.agents.some((a) => a.paneId === p) || o.spawned.some((w) => w.paneId === p)) ?? null;
  const f = { orchestratorOf: owner, workspaceOf: (o: { workspaceId: string }) => ({ id: o.workspaceId, name: 'same-name', orchestrators: all.filter((x) => x.workspaceId === o.workspaceId) }) };
  const panes = ['wx:p0', 'wx:p1', 'wx:w1', 'wx:w2', 'wx:p2', 'wy:p1'];
  const sid = (pane: string) => `scope-${pane.replace(':', '-')}`;
  const CASES: [string, string[]][] = [
    ['wx:p0', ['wx:p0', 'wx:p1', 'wx:w1', 'wx:w2', 'wx:p2']],
    ['wx:p1', ['wx:p1', 'wx:w1', 'wx:w2']],
    ['wx:w1', ['wx:w1']],
    ['wx:p2', ['wx:p2']],
    ['wy:p1', ['wy:p1']],
  ];
  before(() => {
    for (const p of panes) {
      const post = (event: string, extra: Record<string, unknown>) => assert.equal(recordHook(f as never, p, { event, sessionId: sid(p), ts: Date.now(), ...extra }), true);
      post('UserPromptSubmit', { promptFull: 'scopemarker prompt' });
      post('PreToolUse', { tool: 'Bash', toolUseId: 't', toolInput: JSON.stringify({ command: 'scopemarker call' }) });
    }
  });

  for (const [caller, visible] of CASES) {
    it(`${caller} reads only ${visible.join(', ')}, through all six queries`, () => {
      const scope = telemetryScope(resolveCaller(f as never, caller));
      const run = (op: string, args: Record<string, unknown>) => runTelemetryOp(op, args, scope) as Record<string, any>;
      const want = visible.map(sid).sort();
      assert.deepEqual(run('sessions', { limit: 100 }).sessions.map((s: { id: string }) => s.id).sort(), want);
      assert.deepEqual(run('actions', { search: 'scopemarker' }).actions.map((a: { sessionId: string }) => a.sessionId).sort(), want);
      assert.deepEqual([...new Set(run('search', { text: 'scopemarker' }).hits.map((h: { sessionId: string }) => h.sessionId))].sort(), want);
      for (const p of panes) {
        const may = visible.includes(p);
        for (const [op, args] of [['timeline', { session: sid(p) }], ['summary', { session: sid(p) }], ['action', { id: `${sid(p)}:t`, input: true }], ['actions', { session: sid(p) }]] as const) {
          if (may) assert.ok(run(op, args));
          else assert.throws(() => run(op, args), /No (session|action)/, `${op} of ${p}`);
        }
      }
    });
  }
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
  const orch = { id: 'wt1:t1', workspaceId: 'wt1', name: 'Session One', level: 'project', leadPaneId: 'wt1:p1', agents: [{ paneId: 'wt1:p1', handle: 'a' }], spawned: [] };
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
    telemetryStore().ingest({ event: 'PreToolUse', sessionId: 'foreign', project: 'other-ws', workspace: 'wt2', tool: 'Bash', toolUseId: 'f', toolInput: { command: 'npm run build:unique-marker' } });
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
