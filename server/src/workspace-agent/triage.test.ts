import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heuristicTriage, parseTriage, triageRequest } from './triage.ts';

const rejecting = async () => {
  throw new Error('claude binary missing');
};

test('heuristic: small single-surface requests are direct', () => {
  assert.equal(heuristicTriage({ requestId: 'r', text: 'Fix the typo in the settings header copy' }).class, 'direct');
  assert.equal(heuristicTriage({ requestId: 'r', text: 'Change the badge colour to green', kind: 'feature' }).class, 'direct');
});

test('heuristic: multi-part, big or ambiguous requests are planned', () => {
  assert.equal(heuristicTriage({ requestId: 'r', text: 'Do these:\n- add a route\n- add a screen\n- add tests' }).class, 'planned');
  assert.equal(heuristicTriage({ requestId: 'r', text: 'Implement share links across the server and the Mac app' }).class, 'planned');
  assert.equal(heuristicTriage({ requestId: 'r', text: 'Maybe make the intake faster somehow?' }).class, 'planned');
  assert.equal(heuristicTriage({ requestId: 'r', text: 'x'.repeat(500) }).class, 'planned');
});

test('parseTriage reads the model line and rejects junk', () => {
  assert.deepEqual(parseTriage('{"class":"planned","reason":"touches server and app"}'), { class: 'planned', reason: 'touches server and app' });
  assert.equal(parseTriage('Sure! {"class":"direct"} ok')?.class, 'direct');
  assert.equal(parseTriage('{"class":"huge"}'), null);
  assert.equal(parseTriage('no json'), null);
});

test('model decision is recorded with source model and the request id', async () => {
  const d = await triageRequest({ requestId: 'req_1', text: 'Fix the typo' }, async () => '{"class":"planned","reason":"model says so"}', 5);
  assert.deepEqual(d, { class: 'planned', reason: 'model says so', source: 'model', requestId: 'req_1', at: 5 });
});

test('fallback: a throwing model falls back to the heuristic', async () => {
  const direct = await triageRequest({ requestId: 'req_2', text: 'Fix the typo in the header' }, rejecting);
  assert.equal(direct.class, 'direct');
  assert.equal(direct.source, 'heuristic');
  const planned = await triageRequest({ requestId: 'req_3', text: 'Implement a new plugin system across the app' }, rejecting);
  assert.equal(planned.class, 'planned');
  assert.equal(planned.source, 'heuristic');
});

test('fallback: an unparseable model reply falls back too', async () => {
  const d = await triageRequest({ requestId: 'req_4', text: 'Change the label colour' }, async () => 'I think it is small.');
  assert.equal(d.source, 'heuristic');
  assert.equal(d.class, 'direct');
});

test('fallback: a model that never answers is cut off by the timeout signal', async () => {
  const hang = (_p: string, _m?: string, o?: { signal?: AbortSignal }) => new Promise<string>((_, rej) => o?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
  const d = await triageRequest({ requestId: 'req_5', text: 'Fix the typo' }, hang, 1, 10);
  assert.equal(d.source, 'heuristic');
});
