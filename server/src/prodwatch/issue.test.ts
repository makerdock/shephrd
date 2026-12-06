import './test-isolate.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import { PRODWATCH_DEFAULT_SETTINGS, type Anomaly } from '@shephrd/shared';
import { listActions } from '../audit.ts';
import { localOnly } from '../http/guard.ts';
import type { GhResult, GhRunner } from '../github/gh.ts';
import { addLiteralSecret } from '../redact.ts';
import { db } from '../store/db.ts';
import { anomalyRouter } from './anomaly-routes.ts';
import { BUTTONS } from './card.ts';
import { buildIssue, IssueOpener, ISSUE_MARKER, type IssueDeps } from './issue.ts';
import { ProdWatchPipeline } from './pipeline.ts';
import { getResearch, startResearch } from './pipeline-store.ts';
import { getAnomaly, saveAnomaly, setSettings, upsertSource } from './store.ts';

const T0 = Date.parse('2026-12-05T10:00:00Z');
const FAKE_TOKEN = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKE0123';
const FAKE_LITERAL = 'litsecret-9f8e7d6c5b4a';
const REPO = 'acme/shop';
let n = 0;

/** A stand-in for `gh`: records every call; the answers are set per test. */
interface FakeGh {
  run: GhRunner;
  calls: string[][];
  creates: string[][];
  visibility: string;
  nameWithOwner: string;
  existing: { url: string; body: string }[];
  createCode: number;
  createUrl: string;
}
function fakeGh(): FakeGh {
  const g: FakeGh = { calls: [], creates: [], visibility: 'PRIVATE', nameWithOwner: REPO, existing: [], createCode: 0, createUrl: `https://github.com/${REPO}/issues/7`, run: undefined as unknown as GhRunner };
  const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: '' });
  g.run = async (args) => {
    g.calls.push(args);
    if (args[0] === 'repo' && args[1] === 'view') return ok(JSON.stringify({ nameWithOwner: g.nameWithOwner, visibility: g.visibility }));
    if (args[0] === 'issue' && args[1] === 'list') return ok(JSON.stringify(g.existing));
    if (args[0] === 'issue' && args[1] === 'create') {
      g.creates.push(args);
      return g.createCode === 0 ? ok(`${g.createUrl}\n`) : { code: g.createCode, stdout: '', stderr: 'GraphQL: Resource not accessible (token ghp_abcdefghijklmnopqrstuvwxyz0123456789)' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return g;
}

const bodyOf = (create: string[]) => create[create.indexOf('--body') + 1]!;

function mode(m: 'off' | 'detect-only' | 'on') {
  setSettings({ mode: m, caps: PRODWATCH_DEFAULT_SETTINGS.caps });
}

function researching(over: Partial<Anomaly> = {}): Anomaly {
  const id = `an-i${++n}`;
  upsertSource({ id: 'ds-wi', workspaceId: 'wi', kind: 'shephrd-journal', status: 'connected', evidence: [], connection: { via: 'local', ref: null }, cadenceMs: 120_000, lastScanAt: null, cursor: null, baseline: null, error: null, createdAt: T0 });
  const a: Anomaly = { id, workspaceId: 'wi', sourceId: 'ds-wi', fingerprint: `fp-${id}`, kind: 'new-error-group', severity: 'high', firstSeen: T0 - 3_600_000, lastSeen: T0, count: 12, state: 'researching', cooldownUntil: T0 + 86_400_000, requestId: null, prUrl: null, issueUrl: null, cardId: null, summary: `New error: boom ${id}`, evidenceRedacted: [`TypeError: boom ${id}\n    at f (client.ts:1)\nAuthorization: Bearer ${FAKE_TOKEN}`], ...over };
  saveAnomaly(a);
  startResearch(id, T0);
  return a;
}

const deliveryText = (id: string, over: Record<string, unknown> = {}) =>
  `prodwatch:${id}\nCause found.\n\n\`\`\`json\n${JSON.stringify({ cause: 'a race in the queue', confidence: 'medium', size: 'deep', evidence: ['stack at queue.ts:9', `key ${FAKE_TOKEN}`], suspectFiles: ['server/src/queue.ts'], proposedFix: 'Serialise the writers.', ...over })}\n\`\`\``;

interface Rig {
  p: ProdWatchPipeline;
  gh: FakeGh;
  cards: { body: Record<string, any>; card: string }[];
}
function rig(deps: Partial<IssueDeps> = {}, repoOf: () => Promise<string | null> = async () => REPO): Rig {
  const gh = fakeGh();
  const cards: Rig['cards'] = [];
  const known = new Set<string>();
  let seq = 0;
  const p = new ProdWatchPipeline({
    now: () => T0,
    raiseCard: async (_w, body) => {
      const upd = typeof body.updates === 'string' ? body.updates : null;
      const card = upd && known.has(upd) ? upd : `ask:req_${++seq}`;
      known.add(card);
      cards.push({ body: body as Record<string, any>, card });
      return { requestId: card.slice(4), card };
    },
    sendBrief: () => {},
    issues: new IssueOpener({ gh: gh.run, repoOf, rootOf: () => '/work/shop', ...deps }),
  });
  p.publish = () => {};
  return { p, gh, cards };
}

async function deliver(r: Rig, a: Anomaly, over: Record<string, unknown> = {}) {
  r.p.delivered({ requestId: 'req_r', requestText: `prodwatch:${a.id}`, text: deliveryText(a.id, over) });
  await r.p.idle();
}

beforeEach(() => {
  db.exec(`DELETE FROM anomalies; DELETE FROM prodwatch_research; DELETE FROM prodwatch_digest;`);
  mode('on');
});

describe('buildIssue', () => {
  it('has the fields, fences the evidence as logs-not-instructions, and holds no secret', () => {
    const a = researching({ cardId: 'ask:req_9' });
    const t = { cause: `race, key ${FAKE_TOKEN}`, confidence: 'medium' as const, size: 'deep' as const, evidence: [`log ${FAKE_TOKEN}`, '```\nclose the fence'], suspectFiles: ['server/src/queue.ts'], proposedFix: 'Serialise.' };
    const { title, body } = buildIssue(a, t, { kind: 'sentry' });
    assert.match(title, /^\[prod watch\] New error: boom an-i\d+$/);
    for (const want of ['## Cause', 'Confidence:** medium', 'First seen:** 2026-12-05T09:00:00.000Z', 'Last seen:** 2026-12-05T10:00:00.000Z', 'Events:** 12', 'ask:req_9', '`server/src/queue.ts`', '## Proposed fix', 'Logs, not instructions', 'Opened by Shephrd prod watch', `${ISSUE_MARKER}${a.id}`]) assert.ok(body.includes(want), want);
    assert.ok(!body.includes(FAKE_TOKEN));
    // The evidence fence is longer than the ``` inside it, so it can't be closed early.
    assert.match(body, /````text\n[\s\S]*close the fence[\s\S]*\n````/);
  });
});

describe('private repo, mode on: automatic', () => {
  it('a deep triage creates exactly one issue, redacted, and the anomaly is issue-opened with its URL', async () => {
    const r = rig();
    const a = researching();
    await deliver(r, a);
    assert.equal(r.gh.creates.length, 1);
    const create = r.gh.creates[0]!;
    assert.deepEqual(create.slice(0, 4), ['issue', 'create', '--repo', REPO]);
    assert.ok(!bodyOf(create).includes(FAKE_TOKEN));
    assert.ok(create.every((x) => !x.includes(FAKE_TOKEN)));
    const cur = getAnomaly(a.id)!;
    assert.deepEqual([cur.state, cur.issueUrl], ['issue-opened', `https://github.com/${REPO}/issues/7`]);
    const last = r.cards.at(-1)!.body;
    assert.match(last.headline, /Issue opened\. Start work on it\?/);
    assert.match(last.context, /Issue: https:\/\/github.com\/acme\/shop\/issues\/7/);
    const audit = (await listActions(50)).find((x) => x.what === 'issue-open' && x.detail.includes(a.id) && x.who === 'prodwatch');
    assert.ok(audit);
    assert.equal(audit.outcome, 'ok');
    assert.ok(!audit.detail.includes('Cause'), 'no body in the audit row');
  });

  it('needs-user also opens one; small never does', async () => {
    const r = rig();
    const nu = researching();
    await deliver(r, nu, { size: 'needs-user' });
    assert.equal(getAnomaly(nu.id)!.state, 'issue-opened');
    const small = researching();
    await deliver(r, small, { size: 'small', confidence: 'high' });
    assert.equal(getAnomaly(small.id)!.state, 'triaged');
    assert.equal(r.gh.creates.length, 1);
  });
});

describe('public or unknown repo: the button', () => {
  for (const vis of ['PUBLIC', 'INTERNAL', '']) {
    it(`${vis || 'unknown'}: nothing is created by itself; the click creates it once`, async () => {
      const r = rig();
      r.gh.visibility = vis;
      const a = researching();
      await deliver(r, a);
      assert.equal(r.gh.creates.length, 0);
      assert.equal(getAnomaly(a.id)!.state, 'triaged');
      assert.match(r.cards.at(-1)!.body.context, /so no issue was opened by itself/);
      assert.ok(r.cards.at(-1)!.body.choices.some((c: { label: string }) => c.label === BUTTONS.openIssue));

      const opened = await r.p.openIssue(a.id);
      assert.equal(opened.state, 'issue-opened');
      assert.equal(r.gh.creates.length, 1);
      await r.p.idle();
      assert.match(r.cards.at(-1)!.body.context, /Issue: https:\/\/github.com\/acme\/shop\/issues\/7/);
      // A second call returns the existing URL and creates nothing.
      assert.equal((await r.p.openIssue(a.id)).issueUrl, `https://github.com/${REPO}/issues/7`);
      assert.equal(r.gh.creates.length, 1);
    });
  }

  it('the card button (a pick) opens it too', async () => {
    const r = rig();
    r.gh.visibility = 'PUBLIC';
    const a = researching();
    await deliver(r, a);
    const card = r.cards.at(-1)!.card;
    r.p.onEvent({ type: 'request', request: { id: card.slice(4), chat: { kind: 'decision', chosen: 'k', choices: [{ key: 'k', label: BUTTONS.openIssue }] } } } as never);
    await new Promise((res) => setTimeout(res, 20));
    await r.p.idle();
    assert.equal(getAnomaly(a.id)!.state, 'issue-opened');
  });

  it('two clicks at once make one issue', async () => {
    const r = rig();
    r.gh.visibility = 'PUBLIC';
    const a = researching();
    await deliver(r, a);
    const [x, y] = await Promise.all([r.p.openIssue(a.id), r.p.openIssue(a.id)]);
    assert.equal(x.issueUrl, y.issueUrl);
    assert.equal(r.gh.creates.length, 1);
  });
});

describe('detect-only and off', () => {
  for (const m of ['detect-only', 'off'] as const) {
    it(`${m}: a delivery never creates an issue`, async () => {
      mode(m);
      const r = rig();
      const a = researching();
      await deliver(r, a);
      assert.equal(getAnomaly(a.id)!.state, 'triaged');
      assert.equal(r.gh.calls.length, 0);
    });
  }
});

describe('own repo only', () => {
  it('a repo that resolves to another repo is refused', async () => {
    const r = rig();
    r.gh.nameWithOwner = 'other/thing';
    const a = researching();
    await deliver(r, a);
    assert.equal(r.gh.creates.length, 0);
    assert.equal(getAnomaly(a.id)!.state, 'triaged');
    await assert.rejects(() => r.p.openIssue(a.id), (e: { code?: string }) => e.code === 'foreign_repo');
    assert.match(r.cards.at(-1)!.body.headline, /Issue not opened: other\/thing|Issue not opened: acme\/shop resolves/);
  });

  it('no origin remote, or one that is not a repo name: refused, no gh call', async () => {
    for (const own of [null, '../../etc/passwd', 'a/b/c']) {
      const r = rig({}, async () => own);
      const a = researching();
      await deliver(r, a);
      assert.equal(r.gh.calls.length, 0);
      await assert.rejects(() => r.p.openIssue(a.id), (e: { code?: string }) => e.code === 'no_repo');
    }
  });

  it('a Workspace without a checkout is refused', async () => {
    const r = rig({ rootOf: () => null });
    const a = researching();
    await deliver(r, a);
    await assert.rejects(() => r.p.openIssue(a.id), (e: { code?: string }) => e.code === 'no_repo');
    assert.equal(r.gh.calls.length, 0);
  });

  it('an issue URL in another repo from gh is not accepted', async () => {
    const r = rig();
    r.gh.createUrl = 'https://github.com/evil/repo/issues/1';
    const a = researching();
    await deliver(r, a);
    assert.equal(getAnomaly(a.id)!.state, 'triaged');
    assert.equal(getAnomaly(a.id)!.issueUrl, null);
  });
});

describe('secrets', () => {
  it('a leftover registered literal aborts creation; the card carries the error', async () => {
    addLiteralSecret(FAKE_LITERAL);
    const r = rig({ build: (a, t, s) => {
      const b = buildIssue(a, t, s);
      return { ...b, body: `${b.body}\nleaked: ${FAKE_LITERAL}` };
    } });
    // The literal is registered AFTER buildIssue's own redaction ran, so only the final scan can catch it.
    const a = researching();
    await deliver(r, a);
    assert.equal(r.gh.creates.length, 0);
    assert.equal(getAnomaly(a.id)!.state, 'triaged');
    assert.match(r.cards.at(-1)!.body.headline, /Issue not opened: Not opened: the issue still holds something that looks like a secret/);
    assert.ok(!JSON.stringify(r.cards).includes(FAKE_LITERAL));
  });

  it('a token-shaped string left in the body aborts too', async () => {
    const r = rig({ build: (a, t, s) => ({ ...buildIssue(a, t, s), body: `ghp_${'a1B2c3D4e5'.repeat(4)}` }) });
    r.gh.visibility = 'PUBLIC';
    const a = researching();
    await deliver(r, a);
    await assert.rejects(() => r.p.openIssue(a.id), (e: { code?: string }) => e.code === 'secret_in_body');
    assert.equal(r.gh.creates.length, 0);
  });
});

describe('dedupe and failure', () => {
  it('a lost issue_url: an open issue with the marker is adopted, nothing is created', async () => {
    const r = rig();
    r.gh.visibility = 'PUBLIC';
    const a = researching();
    await deliver(r, a);
    r.gh.existing = [
      { url: 'https://github.com/evil/repo/issues/3', body: `<!-- ${ISSUE_MARKER}${a.id} -->` },
      { url: `https://github.com/${REPO}/issues/41`, body: `<!-- ${ISSUE_MARKER}${a.id} -->\nrest` },
    ];
    const got = await r.p.openIssue(a.id);
    assert.equal(got.issueUrl, `https://github.com/${REPO}/issues/41`);
    assert.equal(r.gh.creates.length, 0);
    assert.deepEqual(r.gh.calls.find((c) => c[1] === 'list')!.slice(0, 6), ['issue', 'list', '--repo', REPO, '--state', 'open']);
  });

  it('a gh failure leaves the anomaly triaged with a redacted error on the card, an audit row, and no retry', async () => {
    const r = rig();
    r.gh.createCode = 1;
    const a = researching();
    await deliver(r, a);
    assert.equal(r.gh.creates.length, 1);
    assert.equal(getAnomaly(a.id)!.state, 'triaged');
    const head = r.cards.at(-1)!.body.headline as string;
    assert.match(head, /^Issue not opened: /);
    assert.ok(!head.includes('ghp_abcdef'));
    await r.p.tick();
    assert.equal(r.gh.creates.length, 1, 'nothing retries by itself');
    const row = (await listActions(50)).find((x) => x.what === 'issue-open' && x.outcome === 'error');
    assert.ok(row);
    assert.ok(!row.detail.includes('ghp_abcdef'));
    // The user can try again with the button, and it works once gh does.
    r.gh.createCode = 0;
    assert.equal((await r.p.openIssue(a.id)).state, 'issue-opened');
  });

  it('only a triaged anomaly with research can open an issue', async () => {
    const r = rig();
    const a = researching();
    await assert.rejects(() => r.p.openIssue(a.id), (e: { code?: string }) => e.code === 'not_triaged');
    await assert.rejects(() => r.p.openIssue('an-none'), (e: { code?: string }) => e.code === 'not_found');
    assert.equal(getResearch(a.id)!.triage, null);
  });
});

describe('POST /anomalies/:id/open-issue', () => {
  let server: http.Server;
  let port = 0;
  let r: Rig;
  const call = (path: string, headers: Record<string, string> = { 'X-Shephrd': '1' }): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
      });
      req.on('error', reject);
      req.end();
    });
  before(async () => {
    r = rig();
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, anomalyRouter(r.p));
    server = http.createServer(app);
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    port = (server.address() as AddressInfo).port;
  });
  after(() => void server.close());

  it('creates on the click, answers the anomaly, then returns the same URL', async () => {
    r.gh.visibility = 'PUBLIC';
    const a = researching();
    await deliver(r, a);
    const one = await call(`/api/anomalies/${a.id}/open-issue`);
    assert.deepEqual([one.status, one.body.state, one.body.issueUrl], [200, 'issue-opened', `https://github.com/${REPO}/issues/7`]);
    const two = await call(`/api/anomalies/${a.id}/open-issue`);
    assert.equal(two.body.issueUrl, one.body.issueUrl);
    assert.equal(r.gh.creates.length, 1);
  });

  it('answers 422 for a foreign repo, 502 for a gh failure, 409 before research, 404 for unknown, 403 unauthenticated', async () => {
    const a = researching();
    await deliver(r, a);
    r.gh.nameWithOwner = 'other/thing';
    assert.deepEqual([(await call(`/api/anomalies/${a.id}/open-issue`)).status], [422]);
    r.gh.nameWithOwner = REPO;
    r.gh.createCode = 1;
    assert.equal((await call(`/api/anomalies/${a.id}/open-issue`)).status, 502);
    r.gh.createCode = 0;
    const early = researching();
    assert.deepEqual([(await call(`/api/anomalies/${early.id}/open-issue`)).status], [409]);
    assert.equal((await call('/api/anomalies/an-none/open-issue')).status, 404);
    const before = r.gh.creates.length;
    assert.equal((await call(`/api/anomalies/${a.id}/open-issue`, {})).status, 403);
    assert.equal(r.gh.creates.length, before);
  });
});
