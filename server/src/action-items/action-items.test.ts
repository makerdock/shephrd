import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ActionItemResult, ActionItemsSummary, ServerEvent, WisprIngestResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { getRequest } from '../workspace-agent/ledger.ts';
import { extractPrompt, factsExtract, readExtract, type Extractor } from './extract.ts';
import { actionItemsRouter } from './routes.ts';
import { parseNote } from './sources/granola.ts';
import { readIngest } from './sources/wispr.ts';
import { MemoryActionItemStore } from './store.ts';

/**
 * The Action items card end to end on the two fixtures (a sample Granola meeting, a sample Wispr dictation): a canned
 * Granola API over a fake fetch (GET only), a canned extractor, a stand-in Fleet. Every value is made up.
 */

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');
const fixture = (name: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

describe('extract', () => {
  it('reads the model reply, fenced or not, and tells nothing from unusable', () => {
    assert.deepEqual(readExtract('```json\n{"items": ["Send the deck", "  "]}\n```'), ['Send the deck']);
    assert.deepEqual(readExtract('{"items": []}'), []);
    assert.equal(readExtract('sorry'), null);
  });
  it('falls back to the sentences that read like a to-do', () => {
    const lines = factsExtract('Nice call.\n- I will send Maya the deck.\nAction items: review the DPA');
    assert.deepEqual(lines, ['I will send Maya the deck.', 'Action items: review the DPA']);
  });
  it('redacts secrets before the model sees the text', () => {
    assert.ok(!extractPrompt('use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 today', 'wispr', 'x').includes('abcdefghijklmnop'));
  });
});

describe('sources', () => {
  it('parses a Granola note and a Wispr export', () => {
    const n = parseNote(fixture('granola-meeting.json').notes[0]);
    assert.equal(n?.title, 'Pricing sync with Maya');
    assert.match(n!.text, /pricing deck/);
    const r = readIngest({ export: { dictations: [{ uuid: 'a', createdAt: '2026-12-14T10:00:00Z', formattedText: 'Remind me to call Sam about the contract.' }] } });
    assert.ok('entries' in r && r.entries[0]?.id === 'a' && r.entries[0].at > 0);
    assert.ok('error' in readIngest({ nope: 1 }));
  });
});

describe('Action items routes', () => {
  let server: Server;
  let base = '';
  const sent: { workspaceId: string; text: string }[] = [];
  const events: ServerEvent[] = [];
  const store = new MemoryActionItemStore();
  const calls: { url: string; method: string; auth: string }[] = [];
  const seenTexts: string[] = [];
  let key: string | null = null;
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [{ id: 'ws1', name: 'app' }] },
    sendToWorkspaceAgent: (workspaceId: string, text: string) => void sent.push({ workspaceId, text }),
  });
  fleet.on('event', (e: ServerEvent) => events.push(e));
  const extract: Extractor = async (text, ctx) => {
    seenTexts.push(text);
    return ctx.source === 'granola' ? ['Send Maya the pricing deck', 'Follow up with legal about the DPA'] : ['Email the landlord about the lease', 'Book the dentist'];
  };
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', auth: String((init?.headers as Record<string, string>)?.authorization) });
    return new Response(JSON.stringify(fixture('granola-meeting.json')), { status: 200 });
  }) as unknown as typeof fetch;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use(actionItemsRouter(fleet as unknown as Fleet, { store, extract, granolaKey: () => key, fetch: fakeFetch }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const post = async (p: string, body?: unknown) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as never };
  };
  const get = async () => (await (await fetch(`${base}/action-items`)).json()) as ActionItemsSummary;

  it('is not-configured with no Granola key and no Wispr entries, and reads nothing', async () => {
    const s = await get();
    assert.deepEqual(s.sources.map((x) => x.state), ['not-configured', 'not-configured']);
    assert.equal(calls.length, 0);
  });

  it('reads the Granola fixture meeting with GET only and keeps just the items', async () => {
    key = 'grn_test';
    const { json } = await post('/action-items/refresh');
    const s = json as ActionItemsSummary;
    assert.deepEqual(s.items.map((i) => i.summary).sort(), ['Follow up with legal about the DPA', 'Send Maya the pricing deck']);
    assert.ok(s.items.every((i) => i.source === 'granola' && i.title === 'Pricing sync with Maya'));
    assert.ok(calls.length > 0 && calls.every((c) => c.method === 'GET' && c.auth === 'Bearer grn_test' && c.url.startsWith('https://public-api.granola.ai/v1/notes')));
    assert.equal(s.sources[0]!.state, 'ready');
    assert.ok(events.some((e) => e.type === 'action-items'));
    // No raw text anywhere in what is served.
    assert.ok(!JSON.stringify(s).includes('Decided to keep the Team plan'));
  });

  it('ingests the Wispr fixture note once, skipping short and repeated entries', async () => {
    const body = fixture('wispr-note.json');
    const first = (await post('/action-items/wispr/ingest', body)).json as WisprIngestResult;
    assert.deepEqual([first.accepted, first.items], [2, 2]);
    const again = (await post('/action-items/wispr/ingest', body)).json as WisprIngestResult;
    assert.equal(again.accepted, 0);
    assert.equal(seenTexts.filter((t) => t.includes('landlord')).length, 1);
    assert.equal(seenTexts.some((t) => t === 'Thanks.'), false);
    const s = await get();
    assert.equal(s.sources[1]!.state, 'ready');
    assert.equal(s.items.filter((i) => i.source === 'wispr').length, 2);
    assert.equal((await post('/action-items/wispr/ingest', { nope: 1 })).status, 400);
  });

  it('"Work on it" opens a ledger request once; Dismiss hides an item', async () => {
    const s = await get();
    const wispr = s.items.find((i) => i.source === 'wispr')!;
    const r = (await post(`/action-items/items/${encodeURIComponent(wispr.id)}/work`, { workspaceId: 'ws1' })).json as ActionItemResult;
    assert.ok(r.requestId && getRequest(r.requestId));
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.text, /Action items card/);
    assert.match(sent[0]!.text, new RegExp(r.requestId!));
    const twice = (await post(`/action-items/items/${encodeURIComponent(wispr.id)}/work`, { workspaceId: 'ws1' })).json as ActionItemResult;
    assert.equal(twice.requestId, r.requestId);
    assert.equal(sent.length, 1);
    assert.equal((await post(`/action-items/items/${encodeURIComponent(wispr.id)}/work`, { workspaceId: 'nope' })).status, 404);

    const granola = s.items.find((i) => i.source === 'granola')!;
    const d = (await post(`/action-items/items/${encodeURIComponent(granola.id)}/dismiss`)).json as ActionItemResult;
    assert.ok(!d.summary.items.some((i) => i.id === granola.id));
    assert.equal((await post('/action-items/items/missing/dismiss')).status, 404);
  });
});
