import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OutboxPushRequest } from '@shephrd/shared';
import { CloudBridge, type PaneAgentState } from './bridge.ts';
import { MAX_ENTRIES_PER_PUSH, PushRateLimit, readPushEntries } from './ingest.ts';
import { MAX_LINE_BYTES } from './outbox.ts';
import { FakeProvider } from './provider.ts';

/** A bridge over a fake box, like bridge.test.ts, with the deliveries recorded. */
function harness() {
  const p = new FakeProvider();
  const delivered: { route: string; pane: string; body: Record<string, unknown> }[] = [];
  const states: { pane: string; state: PaneAgentState }[] = [];
  let now = 1_000_000;
  const bridge = new CloudBridge(p, {
    loopback: async ({ route, paneId, body }) => {
      delivered.push({ route, pane: paneId, body: body ?? {} });
      return { status: 200, body: { ok: true } };
    },
    reportState: async (pane, state) => void states.push({ pane, state }),
    now: () => now,
  });
  return { p, bridge, delivered, states };
}

async function boxOf(p: FakeProvider): Promise<string> {
  return (await p.create({ name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
}

const push = (entries: Record<string, unknown>[], box = 'box-1'): OutboxPushRequest => ({ box, entries: entries as unknown as OutboxPushRequest['entries'] });

test('a valid push is accepted: every entry parses like a file line', () => {
  const read = readPushEntries(
    push([
      { id: '1-a', ts: 1, kind: 'report', body: { status: 'started', summary: 'on it' } },
      { id: '2-b', ts: 2, kind: 'hook', body: { event: 'Stop' } },
      { id: '3-c', ts: 3, kind: 'call', v: 1, tool: 'recall', args: { query: 'auth' } },
    ]),
  );
  assert.ok(!('error' in read));
  assert.equal(read.entries.length, 3);
  assert.equal(read.rejected, 0);
});

test('malformed envelopes are refused whole', () => {
  for (const bad of [null, {}, { box: 'b' }, { box: 'b', entries: 'x' }, { box: '../etc', entries: [] }, { box: 'b', entries: [], extra: 1 }]) {
    const read = readPushEntries(bad);
    assert.ok('error' in read, JSON.stringify(bad));
  }
  // More entries than one push may hold.
  const many = { box: 'b', entries: Array.from({ length: MAX_ENTRIES_PER_PUSH + 1 }, (_, i) => ({ id: `e${i}`, ts: 1, kind: 'hook', body: {} })) };
  assert.ok('error' in readPushEntries(many));
});

test('entries the loose envelope passes but the strict parse refuses are rejected one by one', () => {
  const read = readPushEntries(
    push([
      { id: 'ok-1', ts: 1, kind: 'hook', body: { event: 'Stop' } },
      // No body: the envelope allows it (optional), the strict parser does not.
      { id: 'nobody', ts: 1, kind: 'hook' },
      // An id the dedupe/inbox layer could not use.
      { id: 'not a safe id!', ts: 1, kind: 'hook', body: {} },
      // A plan without its body, same story.
      { id: 'noplanbody', ts: 1, kind: 'plan' },
    ]),
  );
  assert.ok(!('error' in read));
  assert.deepEqual(read.entries.map((e) => e.id), ['ok-1']);
  assert.equal(read.rejected, 3);
});

test('an entry of a kind the outbox does not know is rejected by the strict parse', () => {
  // `kind` fails the zod enum first: the whole push is malformed, as it should be — the box only ever writes real kinds.
  const read = readPushEntries(push([{ id: 'x', ts: 1, kind: 'exec' }]));
  assert.ok('error' in read);
});

test('an oversized entry is rejected, a capped-size one accepted', () => {
  const big = 'x'.repeat(MAX_LINE_BYTES);
  const read = readPushEntries(push([{ id: 'big-1', ts: 1, kind: 'report', body: { summary: big } }, { id: 'small-1', ts: 1, kind: 'report', body: { summary: 'fine' } }]));
  assert.ok(!('error' in read));
  assert.equal(read.rejected, 1);
  assert.deepEqual(read.entries.map((e) => e.id), ['small-1']);
});

test('acceptPush delivers pushed entries in order through the same routes, once', async () => {
  const h = harness();
  const box = await boxOf(h.p);
  h.bridge.track(box, 'wH:p9');
  const read = readPushEntries(
    push([
      { id: 'p1', ts: 1, kind: 'report', body: { status: 'started', summary: 'on it' } },
      { id: 'p2', ts: 2, kind: 'hook', body: { event: 'Notification' } },
    ]),
  );
  assert.ok(!('error' in read));
  const out = await h.bridge.acceptPush(box, read.entries);
  assert.deepEqual(out, { accepted: 2, duplicate: 0 });
  assert.deepEqual(h.delivered.map((d) => [d.route, d.pane]), [
    ['/api/mcp/report', 'wH:p9'],
    ['/api/hooks/claude', 'wH:p9'],
  ]);
  assert.deepEqual(h.states, [{ pane: 'wH:p9', state: 'blocked' }]);
});

test('a re-pushed or already-polled entry is a duplicate and never delivered twice', async () => {
  const h = harness();
  const box = await boxOf(h.p);
  h.bridge.track(box, 'wH:p9');
  const entries = () => {
    const read = readPushEntries(push([{ id: 'same-1', ts: 1, kind: 'report', body: { summary: 's' } }]));
    assert.ok(!('error' in read));
    return read.entries;
  };
  assert.deepEqual(await h.bridge.acceptPush(box, entries()), { accepted: 1, duplicate: 0 });
  assert.deepEqual(await h.bridge.acceptPush(box, entries()), { accepted: 0, duplicate: 1 });
  assert.equal(h.delivered.length, 1);
  // A repeat within one push: the second occurrence is the duplicate.
  const read = readPushEntries(
    push([
      { id: 'twice', ts: 1, kind: 'report', body: { summary: 'a' } },
      { id: 'twice', ts: 1, kind: 'report', body: { summary: 'a' } },
    ]),
  );
  assert.ok(!('error' in read));
  assert.deepEqual(await h.bridge.acceptPush(box, read.entries), { accepted: 1, duplicate: 1 });
  assert.equal(h.delivered.length, 2);
});

test('a box the bridge does not track gets no delivery', async () => {
  const h = harness();
  const out = await h.bridge.acceptPush('no-such-box', []);
  assert.equal(out, null);
});

test('the rate limit admits a burst and then refuses', () => {
  let now = 1_000;
  const limit = new PushRateLimit(3, 60_000, () => now);
  assert.equal(limit.admit('b'), true);
  assert.equal(limit.admit('b'), true);
  assert.equal(limit.admit('b'), true);
  assert.equal(limit.admit('b'), false);
  assert.equal(limit.admit('other'), true);
  now += 61_000;
  assert.equal(limit.admit('b'), true);
});
