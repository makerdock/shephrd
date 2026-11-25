import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ServerEvent, SlackItemResult, SlackSummary } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { getRequest } from '../workspace-agent/ledger.ts';
import { slackSummaryRouter } from './routes.ts';
import type { SlackMatch, TriageMark } from './summary.ts';

/**
 * The Slack card's routes over a stand-in Fleet, a mocked Composio and a canned triage: "Work on it" opens a ledger
 * request and sends the Workspace agent the Slack text, permalink and who asked (once); Dismiss hides an item for good;
 * a moved request re-pushes the list. Every Slack value is made up; the ledger is the temp `SHEPHRD_DATA_DIR`.
 */

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const now = Date.now();
const ts = (ms: number) => (ms / 1000).toFixed(6);
const c1 = { id: 'C1', name: 'support' };
const bug: SlackMatch = { channel: c1, ts: ts(now - 60_000), user: 'ULE', username: 'lena', text: 'Share links 404 on staging', permalink: 'https://demo.slack.com/archives/C1/p1' };
const ask: SlackMatch = { channel: c1, ts: ts(now - 120_000), user: 'UMA', username: 'maya', text: '<@UME> can you approve the release?', permalink: 'https://demo.slack.com/archives/C1/p2' };

describe('Slack card routes', () => {
  let server: Server;
  let base = '';
  const sent: { workspaceId: string; text: string }[] = [];
  const events: ServerEvent[] = [];
  const store = new Map<string, TriageMark>();
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [{ id: 'ws1', name: 'app' }] },
    sendToWorkspaceAgent: (workspaceId: string, text: string) => void sent.push({ workspaceId, text }),
  });
  fleet.on('event', (e: ServerEvent) => events.push(e));

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use(
      slackSummaryRouter(fleet as unknown as Fleet, {
        svc: {
          key: () => 'test-key',
          isConnected: async () => true,
          execute: async <T,>(slug: string) =>
            (slug === 'SLACK_TEST_AUTH' ? { user_id: 'UME', user: 'me' } : slug === 'SLACK_SEARCH_MESSAGES' ? { messages: { matches: [bug, ask] } } : {}) as T,
        },
        marks: { list: () => [...store.values()], save: (m) => void store.set(m.id, m) },
        triage: async (msgs) => msgs.map((m) => ({ kind: m.mention ? ('ask' as const) : ('bug' as const), ref: m.ref, refs: [m.ref], summary: `about ${m.who}` })),
      }),
    );
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const post = async (p: string, body?: unknown) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };

  it('refresh serves the triage list', async () => {
    const r = await post('/slack-summary/refresh');
    assert.equal(r.status, 200);
    assert.deepEqual((r.body as SlackSummary).items.map((i) => [i.kind, i.who]), [['bug', 'lena'], ['ask', 'maya']]);
  });

  it('"Work on it" opens a request and hands the Workspace agent the Slack text, permalink and who asked', async () => {
    const list = (await (await fetch(`${base}/slack-summary`)).json()) as SlackSummary;
    const item = list.items[0]!;
    const r = await post(`/slack-summary/items/${encodeURIComponent(item.id)}/work`, { workspaceId: 'ws1' });
    assert.equal(r.status, 200);
    const out = r.body as SlackItemResult;
    assert.match(out.requestId!, /^req_/);
    assert.equal(out.summary.items[0]!.work!.requestId, out.requestId);
    assert.equal(out.summary.items[0]!.work!.status, 'open');
    const req = getRequest(out.requestId!)!;
    assert.equal(req.workspaceId, 'ws1');
    assert.equal(req.text, 'Slack bug report from lena: about lena');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.workspaceId, 'ws1');
    assert.match(sent[0]!.text, /^\[shephrd\] New request from the Overview's Slack card: a bug report from lena in #support/);
    assert.match(sent[0]!.text, new RegExp(`passing requestId ${out.requestId}`));
    assert.match(sent[0]!.text, /Slack link: https:\/\/demo\.slack\.com\/archives\/C1\/p1/);
    assert.match(sent[0]!.text, /> lena: Share links 404 on staging/);
    assert.ok(events.some((e) => e.type === 'request' && e.request.id === out.requestId));

    // A second press doesn't send it twice.
    const again = await post(`/slack-summary/items/${encodeURIComponent(item.id)}/work`, { workspaceId: 'ws1' });
    assert.equal(again.body.requestId, out.requestId);
    assert.equal(sent.length, 1);

    // The request moved (a Session started): the card is pushed again with its state.
    const before = events.filter((e) => e.type === 'slack-summary').length;
    fleet.emit('event', { type: 'request', request: { ...req, status: 'in-progress' } } satisfies ServerEvent);
    assert.equal(events.filter((e) => e.type === 'slack-summary').length, before + 1);
  });

  it('refuses an unknown Workspace or item', async () => {
    const list = (await (await fetch(`${base}/slack-summary`)).json()) as SlackSummary;
    assert.equal((await post(`/slack-summary/items/${encodeURIComponent(list.items[1]!.id)}/work`, { workspaceId: 'nope' })).status, 404);
    assert.equal((await post('/slack-summary/items/C9%3A1/work', { workspaceId: 'ws1' })).status, 404);
    assert.equal((await post('/slack-summary/items/C9%3A1/dismiss')).status, 404);
  });

  it('Dismiss hides the item, and it stays hidden', async () => {
    const list = (await (await fetch(`${base}/slack-summary`)).json()) as SlackSummary;
    const askItem = list.items.find((i) => i.kind === 'ask')!;
    const r = await post(`/slack-summary/items/${encodeURIComponent(askItem.id)}/dismiss`);
    assert.equal(r.status, 200);
    assert.ok(!(r.body as SlackItemResult).summary.items.some((i) => i.id === askItem.id));
    const later = (await (await fetch(`${base}/slack-summary`)).json()) as SlackSummary;
    assert.ok(!later.items.some((i) => i.id === askItem.id));
  });
});
