import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DELIVERY_TEXT_CAP, applyDelivery, autoCloseReason, inDeliveryGrace, readDelivery } from './outcomes.ts';
import { REPORT_DETAILS_CAP, agentDeliveredText, capAtLine, findReport } from './read-report.ts';
import { newRequest, saveRequest } from './ledger.ts';

const findings = Array.from({ length: 250 }, (_, i) => `${i + 1}. IMPORTANT, FAIL (item ${i}): the kill-guard is bypassable.`).join('\n');
const deliver = (details: string) => readDelivery({ summary: 'Done', details, link: 'https://github.com/a/b/pull/643' }, 'ops', 'ws:t1', 1000);

test('a long delivered report keeps its findings whole up to the cap, then ends at a line with a pointer', () => {
  const d = deliver(findings);
  assert.ok(d.details!.length > REPORT_DETAILS_CAP, 'the stored details are not cut at 2000');
  const t = agentDeliveredText(d, 'req_1');
  assert.ok(t.includes('1. IMPORTANT'));
  assert.match(t, /read_report req_1/);
  assert.ok(t.indexOf('read_report req_1') < t.indexOf('1. IMPORTANT'), 'the pointer comes first, so the remembered copy keeps it');
  const kept = t.slice(t.indexOf('(1. IMPORTANT') + 1, t.indexOf('\n… [cut'));
  assert.ok(kept.length <= REPORT_DETAILS_CAP);
  assert.ok(findings.split('\n').includes(kept.split('\n').at(-1)!), 'cut on a line boundary');
});

test('a short report is sent whole and still names read_report', () => {
  const t = agentDeliveredText(deliver('all green: 12 tests'), 'req_2');
  assert.ok(t.includes('(all green: 12 tests)'));
  assert.ok(!t.includes('[cut'));
});

test('capAtLine falls back to a hard cut for one long line', () => {
  assert.equal(capAtLine('x'.repeat(50), 10).text, 'x'.repeat(10));
  assert.equal(capAtLine('short', 10).cut, false);
});

test('the full text is readable after the Session is gone, by request, session or artifact id', () => {
  const r = newRequest('ws-rr', 'test #643', null);
  r.sessions.push({ orchestratorId: 'ws:t9', paneId: 'ws:p9', label: 'Test #643' });
  const d = { ...deliver(findings), orchestratorId: 'ws:t9', artifactId: 'art-0123456789ab' };
  applyDelivery(r, d);
  saveRequest(r);
  for (const key of [r.id, 'ws:t9', 'ws:p9', 'Test #643', 'art-0123456789ab']) assert.equal(findReport('ws-rr', key)?.delivery.details, findings, key);
  assert.equal(findReport('other-ws', r.id), null, 'another Workspace cannot read it');
  assert.equal(findReport('ws-rr', 'req_nope'), null);
});

test('delivery grace window: held for ops/answer until it passes, not for pr/plan or a decided card', () => {
  const r = { delivery: { deliveredAt: 1000 }, decision: null };
  assert.equal(inDeliveryGrace('ops', r, 1000 + 5 * 60_000, 600_000), true);
  assert.equal(inDeliveryGrace('answer', r, 1000 + 11 * 60_000, 600_000), false);
  assert.equal(inDeliveryGrace('ops', r, 1001, 0), false, 'zero disables it');
  assert.equal(inDeliveryGrace('ops', { ...r, decision: { kind: 'done' } }, 1001, 600_000), false);
  assert.equal(inDeliveryGrace('plan', r, 1001, 600_000), false);
  assert.equal(inDeliveryGrace('pr', r, 1001, 600_000), false);
});

test('a Session lookup returns only that Session\'s own report, never another Session\'s on the same request', () => {
  const r = newRequest('ws-rr2', 'two sessions', null);
  r.sessions.push({ orchestratorId: 'ws:tA', paneId: 'ws:pA', label: 'A' }, { orchestratorId: 'ws:tB', paneId: 'ws:pB', label: 'B' }, { orchestratorId: 'ws:tC', paneId: 'ws:pC', label: 'C' });
  applyDelivery(r, { ...deliver('report from A'), orchestratorId: 'ws:tA' });
  applyDelivery(r, { ...deliver('report from B'), orchestratorId: 'ws:tB' });
  saveRequest(r);
  assert.equal(findReport('ws-rr2', 'ws:tA')?.delivery.details, 'report from A', 'A is not overwritten by B');
  assert.equal(findReport('ws-rr2', 'ws:pB')?.delivery.details, 'report from B');
  assert.equal(findReport('ws-rr2', 'ws:tC'), null, 'C never delivered: 404, not B\'s report');
  assert.equal(findReport('ws-rr2', r.id)?.delivery.details, 'report from B', 'the request id is its latest');
  assert.equal(findReport('ws-rr2', r.id)?.others.length, 1);
  assert.equal(findReport('ws-rr2', 'ws:tA')?.decision, null);
});

test('text over the caps is cut at a line with a marker and flagged', () => {
  const big = Array.from({ length: 2000 }, (_, i) => `line ${i} of the findings, padded out a little`).join('\n');
  const d = readDelivery({ summary: big, details: big }, 'answer', 'ws:t1', 1);
  for (const t of [d.summary, d.details!]) {
    assert.match(t, /\n\[truncated \d+ chars\]$/);
    assert.ok(t.length < DELIVERY_TEXT_CAP + 40);
    assert.match(t.split('\n').at(-2)!, /^line \d+ of the findings, padded out a little$/, 'ends on a whole line');
  }
  assert.ok(d.truncatedChars! > 0);
  const r = newRequest('ws-rr3', 'big', null);
  applyDelivery(r, d);
  saveRequest(r);
  assert.equal(findReport('ws-rr3', r.id)?.truncated, true);
  assert.equal(findReport('ws-rr', 'x'), null);
  assert.equal(readDelivery({ summary: 'short', details: 'short' }, 'answer', 'ws:t1', 1).truncatedChars, undefined);
});

test('auto-close with the window: held until it passes, then closes; Done closes it early', () => {
  const MIN = 60_000;
  const at = 5_000_000;
  const ops = { ...deliver('verified'), deliveredAt: at };
  const req = { delivery: ops, decision: null };
  const closeAt = (now: number, r: { delivery: typeof ops; decision: { kind: 'done'; note: null; at: number; by: 'user' } | null }) =>
    autoCloseReason('ops', r, [], 'main', undefined, 'ws:t1') !== null && !inDeliveryGrace('ops', r, now, 10 * MIN);
  assert.equal(closeAt(at + 3 * MIN, req), false, 'inside the window it stays open');
  assert.equal(closeAt(at + 11 * MIN, req), true, 'after it, it closes');
  assert.equal(closeAt(at + MIN, { delivery: ops, decision: { kind: 'done', note: null, at: at + 1, by: 'user' } }), true, 'Done on the card closes it at once');
});
