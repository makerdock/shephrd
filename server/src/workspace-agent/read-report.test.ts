import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDelivery } from './outcomes.ts';
import { REPORT_DETAILS_CAP, agentDeliveredText, capAtLine, findReport } from './read-report.ts';
import { inDeliveryGrace } from './attention.ts';
import { newRequest, saveRequest } from './ledger.ts';
import { applyDelivery } from './outcomes.ts';

const findings = Array.from({ length: 250 }, (_, i) => `${i + 1}. IMPORTANT, FAIL (item ${i}): the kill-guard is bypassable.`).join('\n');
const deliver = (details: string) => readDelivery({ summary: 'Done', details, link: 'https://github.com/a/b/pull/643' }, 'ops', 'ws:t1', 1000);

test('a long delivered report keeps its findings whole up to the cap, then ends at a line with a pointer', () => {
  const d = deliver(findings);
  assert.ok(d.details!.length > REPORT_DETAILS_CAP, 'the stored details are not cut at 2000');
  const t = agentDeliveredText(d, 'req_1');
  assert.ok(t.includes('1. IMPORTANT'));
  assert.match(t, /read_report req_1/);
  const kept = t.slice(t.indexOf('(') + 1, t.indexOf('\n… [cut'));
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
