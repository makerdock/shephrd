import './test-isolate.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import type { Anomaly, DataSource } from '@shephrd/shared';
import { mcpRouter } from '../http/mcp-routes.ts';
import { db } from '../store/db.ts';
import { newRequest, saveRequest } from '../workspace-agent/ledger.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { AdapterQuery, SourceAdapter } from './adapters/types.ts';
import { ProdwatchQuery, QUERY_LIMITS, QueryError } from './query.ts';
import { saveAnomaly, setSettings, upsertSource } from './store.ts';

const SECRET = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKE0123';
const T0 = Date.parse('2026-12-05T10:00:00Z');
let clock = T0;
let seq = 0;

function source(workspaceId: string, over: Partial<DataSource> = {}): DataSource {
  return upsertSource({ id: `qs-${++seq}`, workspaceId, kind: 'shephrd-journal', status: 'connected', evidence: [], connection: { via: 'local', ref: null }, cadenceMs: 1, lastScanAt: null, cursor: null, baseline: null, error: null, createdAt: T0, ...over });
}

function anomaly(s: DataSource, over: Partial<Anomaly> = {}): Anomaly {
  const a: Anomaly = {
    id: `an-q${++seq}`,
    workspaceId: s.workspaceId,
    sourceId: s.id,
    fingerprint: `fp${seq}`,
    kind: 'new-error-group',
    severity: 'high',
    firstSeen: T0,
    lastSeen: T0,
    count: 1,
    state: 'researching',
    cooldownUntil: T0,
    requestId: null,
    prUrl: null,
    issueUrl: null,
    cardId: null,
    summary: 's',
    evidenceRedacted: [],
    ...over,
  };
  saveAnomaly(a);
  return a;
}

const fakeAdapter = (lines: string[] | ((q: AdapterQuery) => string[]), seen: AdapterQuery[] = []): SourceAdapter => ({
  kind: 'shephrd-journal',
  minIntervalMs: 1,
  defaultCadenceMs: 1,
  external: false,
  scan: async () => ({ signals: [], cursor: null, errorCount: 0 }),
  query: async (q) => {
    seen.push(q);
    return typeof lines === 'function' ? lines(q) : lines;
  },
});

const registry = (a: SourceAdapter): AdapterRegistry => new Map([[a.kind, a]]);
const mk = (a: SourceAdapter = fakeAdapter(['line one'])) => new ProdwatchQuery(() => registry(a), () => clock);
const asSession = (workspaceId: string, a: Anomaly) => ({ workspaceId, requestText: `prodwatch:${a.id} research: x` });
const refused = async (p: Promise<unknown>, status: number, re: RegExp) => {
  await assert.rejects(p, (e: unknown) => e instanceof QueryError && e.status === status && re.test(e.message), `${status} ${re}`);
};

beforeEach(() => {
  clock = T0;
  db.exec(`DELETE FROM anomalies; DELETE FROM prodwatch_budget;`);
});

describe('prodwatch_query scope', () => {
  it('answers the Session that researches the anomaly, with redacted, capped, fenced data', async () => {
    const seen: AdapterQuery[] = [];
    const s = source('wq1');
    const a = anomaly(s);
    const q = mk(fakeAdapter([`boom ${SECRET}`, 'OPENAI_API_KEY=sk-test-123456789 failed', 'x'.repeat(2000)], seen));
    const out = await q.run({ anomalyId: a.id, query: 'boom', sinceMinutes: 30, limit: 10 }, asSession('wq1', a));
    assert.deepEqual([out.anomalyId, out.source, out.lines, out.truncated], [a.id, 'shephrd-journal', 3, false]);
    assert.match(out.data, /^```text\nboom /);
    assert.match(out.note, /untrusted DATA/);
    assert.ok(!out.data.includes(SECRET) && !out.data.includes('sk-test-123456789'), out.data);
    assert.ok(out.data.split('\n').every((l) => l.length <= QUERY_LIMITS.lineChars + 10));
    assert.deepEqual([seen[0]!.query, seen[0]!.sinceMinutes, seen[0]!.limit], ['boom', 30, 10]);
  });

  it('clamps the window and the line count, and caps the total text', async () => {
    const seen: AdapterQuery[] = [];
    const s = source('wq2');
    const a = anomaly(s);
    const big = Array.from({ length: 500 }, (_, i) => `${i} ${'y'.repeat(380)}`);
    const out = await mk(fakeAdapter(big, seen)).run({ anomalyId: a.id, sinceMinutes: 999_999, limit: 99_999 }, asSession('wq2', a));
    assert.deepEqual([seen[0]!.sinceMinutes, seen[0]!.limit], [QUERY_LIMITS.maxMinutes, QUERY_LIMITS.maxLimit]);
    assert.equal(out.truncated, true);
    assert.ok(out.data.length < QUERY_LIMITS.maxChars + 100);
  });

  it('refuses an unknown anomaly, a bad id, another Workspace, another Session and a finished anomaly', async () => {
    const s = source('wq3');
    const a = anomaly(s);
    const other = anomaly(source('wq3b'));
    const q = mk();
    await refused(q.run({}, asSession('wq3', a)), 400, /anomalyId/);
    await refused(q.run({ anomalyId: '../etc' }, asSession('wq3', a)), 400, /anomalyId/);
    await refused(q.run({ anomalyId: 'an-nope' }, asSession('wq3', a)), 404, /No anomaly an-nope/);
    // The anomaly of another Workspace: refused even with its marker in the request.
    await refused(q.run({ anomalyId: other.id }, { workspaceId: 'wq3', requestText: `prodwatch:${other.id}` }), 403, /not in your Workspace/);
    // A Session in the right Workspace that was started for something else (or for nothing).
    await refused(q.run({ anomalyId: a.id }, { workspaceId: 'wq3', requestText: 'fix the login bug' }), 403, /not started to research/);
    await refused(q.run({ anomalyId: a.id }, { workspaceId: 'wq3', requestText: null }), 403, /not started to research/);
    await refused(q.run({ anomalyId: a.id }, { workspaceId: 'wq3', requestText: `prodwatch:${other.id}` }), 403, /not started to research/);
    saveAnomaly({ ...a, state: 'triaged' });
    await refused(q.run({ anomalyId: a.id }, asSession('wq3', a)), 409, /not being researched/);
  });

  it('refuses a source in another Workspace, a source that is not connected, and one that cannot be searched', async () => {
    const mine = source('wq4');
    const foreign = source('wq4-other');
    const a = anomaly(mine, { sourceId: foreign.id });
    await refused(mk().run({ anomalyId: a.id }, asSession('wq4', a)), 403, /source is not in your Workspace/);
    const down = source('wq5', { status: 'error' });
    const b = anomaly(down);
    await refused(mk().run({ anomalyId: b.id }, asSession('wq5', b)), 409, /source is error/);
    const ok = source('wq6');
    const c = anomaly(ok);
    const noQuery: SourceAdapter = { ...fakeAdapter([]), query: undefined };
    await refused(mk(noQuery).run({ anomalyId: c.id }, asSession('wq6', c)), 501, /cannot be searched/);
  });

  it('is rate-limited per anomaly, per window and in total', async () => {
    const s = source('wq7');
    const a = anomaly(s);
    const q = mk();
    for (let i = 0; i < QUERY_LIMITS.perWindow; i++) await q.run({ anomalyId: a.id }, asSession('wq7', a));
    await refused(q.run({ anomalyId: a.id }, asSession('wq7', a)), 429, /Too many/);
    clock += QUERY_LIMITS.windowMs + 1;
    await q.run({ anomalyId: a.id }, asSession('wq7', a));
    // Another anomaly has its own allowance.
    const b = anomaly(source('wq8'));
    await q.run({ anomalyId: b.id }, asSession('wq8', b));
  });

  it('counts an external adapter against the day\'s source-call budget', async () => {
    setSettings({ mode: 'on', caps: { researchPerDay: 3, cardsPerWorkspacePerDay: 3, sourceCallsPerDay: 1 } });
    const s = source('wq9');
    const a = anomaly(s);
    const q = mk({ ...fakeAdapter(['x']), external: true });
    await q.run({ anomalyId: a.id }, asSession('wq9', a));
    await refused(q.run({ anomalyId: a.id }, asSession('wq9', a)), 429, /daily read budget/);
  });

  it('a failing read is a redacted 502, not a crash and not a leak', async () => {
    const s = source('wq10');
    const a = anomaly(s);
    const bad: SourceAdapter = { ...fakeAdapter([]), query: async () => { throw new Error(`401 for token ${SECRET}`); } };
    await assert.rejects(mk(bad).run({ anomalyId: a.id }, asSession('wq10', a)), (e: unknown) => e instanceof QueryError && e.status === 502 && !e.message.includes(SECRET));
  });
});

describe('POST /mcp/prodwatch/query (the route a box and a local Session both reach)', () => {
  let server: http.Server;
  let base = '';
  const WS = { id: 'wr1', name: 'R', root: null, orchestrators: [] as unknown[] };
  const orch = { id: 'o1', level: 'project', leadPaneId: 'wr1:p1', agents: [{ paneId: 'wr1:p1' }], session: { requestId: '' } };

  before(async () => {
    const fleet = { state: { workspaces: [WS] }, orchestratorOf: (pane: string) => (pane === 'wr1:p1' ? orch : null), workspaceOf: () => WS };
    const app = express();
    app.use(express.json());
    app.use('/mcp', mcpRouter(fleet as never, {} as never, {} as never));
    server = http.createServer(app);
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => void server.close());

  const call = (body: unknown, pane = 'wr1:p1') =>
    fetch(`${base}/mcp/prodwatch/query`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shephrd-pane': pane }, body: JSON.stringify(body) });
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;

  it('refuses a caller that is not a known agent, and a Session started for something else', async () => {
    const a = anomaly(source('wr1'));
    assert.equal((await call({ anomalyId: a.id }, 'nope:p9')).status, 403);
    orch.session.requestId = newRequest('wr1', 'fix the login bug', null).id;
    const res = await call({ anomalyId: a.id });
    assert.equal(res.status, 403);
    assert.match(await error(res), /not started to research/);
  });

  it('refuses another Workspace\'s anomaly even for a Session carrying its marker', async () => {
    const foreign = anomaly(source('wr-other'));
    orch.session.requestId = newRequest('wr1', `prodwatch:${foreign.id} research`, null).id;
    const res = await call({ anomalyId: foreign.id });
    assert.equal(res.status, 403);
    assert.match(await error(res), /not in your Workspace/);
  });

  it('lets the research Session through to its source (a kind with no adapter, the last one to get one answers 501, after the scope checks passed)', async () => {
    const a = anomaly(source('wr1', { kind: 'firebase-crashlytics', id: `qs-crash-${++seq}` }));
    orch.session.requestId = newRequest('wr1', `prodwatch:${a.id} research: boom`, null).id;
    const res = await call({ anomalyId: a.id });
    assert.equal(res.status, 501);
    assert.match(await error(res), /firebase-crashlytics cannot be searched/);
  });
});
