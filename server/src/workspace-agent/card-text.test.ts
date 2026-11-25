import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionItem, OutcomeDelivery } from '@shephrd/shared';
import { CardText, clip, findCheck, firstSentence, HEADLINE_MAX, parseReply, readHeadline, sentences } from './card-text.ts';
import { readDelivery } from './outcomes.ts';
import { readDecision } from './chat-cards.ts';

// Pure, plus a fake model: no Haiku. Runs under `npm test` (a temp SHEPHRD_DATA_DIR, since card-text.ts opens the db).

// The card from the user's screenshot (2026-11-24): an ops result whose summary and details are a wall of jargon.
const SUMMARY =
  'YOLO 0.1.0 (25), built from main 0d6ff2a, was uploaded to App Store Connect and accepted ("Uploaded YOLO", EXPORT SUCCEEDED, "Uploaded package is processing"). It goes to TestFlight group "Team" once Apple finishes processing, about 10–15 min. The API (deploy 99833495) is live and healthy.';
const DETAILS =
  "App: YOLO Trade (6832632140, trade.yolo.now), version 0.1.0, build 25. Deploy 99833495 is SUCCESS, and /health returns ok:true with db up. Not verified by me: TestFlight processing status. The only App Store Connect key on this Mac (asc CLI) is for another team, so check the TestFlight app for build 25. Warnings only: dSYM upload failed for prebuilt React/Hermes/SDWebImage frameworks.";

const opsItem = (over: Partial<OutcomeDelivery> = {}): AttentionItem => {
  const delivery: OutcomeDelivery = { outcome: 'ops', summary: SUMMARY, link: 'https://appstoreconnect.apple.com/apps/6832632140/testflight/ios', details: DETAILS, orchestratorId: null, deliveredAt: 1, ...over };
  return { id: `outcome:req_${Math.random().toString(16).slice(2)}`, workspaceId: 'ws', kind: 'ops', title: 'Done: TestFlight: latest main', summary: delivery.summary, at: 1, orchestratorId: null, paneId: null, requestId: 'req', pr: null, options: [], actions: ['done', 'retry', 'dismiss'], delivery };
};

test('sentences split on sentence ends, not on version numbers', () => {
  assert.deepEqual(sentences('YOLO 0.1.0 (25) was uploaded. It goes to TestFlight soon.'), ['YOLO 0.1.0 (25) was uploaded.', 'It goes to TestFlight soon.']);
});

test('clip cuts at a word with an ellipsis, and leaves short text alone', () => {
  assert.equal(clip('short', 140), 'short');
  const c = clip('word '.repeat(60), 40);
  assert.ok(c.length <= 40 && c.endsWith('…') && !c.includes('  '));
});

test('readHeadline trims, flattens and caps at 140', () => {
  assert.equal(readHeadline('  Build 25 is up.\n Check TestFlight.  '), 'Build 25 is up. Check TestFlight.');
  assert.equal(readHeadline(''), null);
  assert.equal(readHeadline(42), null);
  assert.ok(readHeadline('x '.repeat(200))!.length <= HEADLINE_MAX);
});

test('the fallback headline is the first sentence, trimmed to 140', () => {
  const h = firstSentence(SUMMARY);
  assert.ok(h.length <= HEADLINE_MAX);
  assert.ok(h.startsWith('YOLO 0.1.0 (25)'));
});

test('findCheck lifts what the agent did not verify, without "by me"', () => {
  assert.equal(findCheck(SUMMARY), null);
  assert.equal(findCheck(SUMMARY, DETAILS), 'Not verified: TestFlight processing status.');
  assert.equal(findCheck('All green. Please check the staging URL before merging.'), 'Please check the staging URL before merging.');
  assert.equal(findCheck('Checks pass and it is a 6-line change.'), null);
});

test("an agent's headline is used as is, and the check comes from its words", () => {
  const ct = new CardText(() => {}, async () => assert.fail('no model call when the agent wrote a headline'));
  const item = ct.apply(opsItem({ headline: 'Build 25 is uploaded. It reaches TestFlight in about 15 min.' }));
  assert.equal(item.headline, 'Build 25 is uploaded. It reaches TestFlight in about 15 min.');
  assert.equal(item.check, 'Not verified: TestFlight processing status.');
});

test('with no headline: the fallback first, then one Haiku call, cached per card', async () => {
  let calls = 0;
  let ready = 0;
  const ct = new CardText(
    () => ready++,
    async (prompt) => {
      calls++;
      assert.match(prompt, /JSON only/);
      assert.match(prompt, /No IDs, hashes/);
      return 'Sure: {"headline": "Build 25 is uploaded and reaches TestFlight in about 15 min.", "check": "Check the TestFlight app for build 25."}';
    },
  );
  const item = opsItem();
  const first = ct.apply({ ...item });
  assert.equal(first.headline, firstSentence(SUMMARY));
  assert.equal(first.check, 'Not verified: TestFlight processing status.');
  await new Promise((r) => setImmediate(r));
  assert.equal(ready, 1);
  const second = ct.apply({ ...item });
  assert.equal(second.headline, 'Build 25 is uploaded and reaches TestFlight in about 15 min.');
  assert.equal(second.check, 'Check the TestFlight app for build 25.');
  ct.apply({ ...item });
  assert.equal(calls, 1);
});

test('a failed or garbled model reply keeps the fallback and is not retried every rebuild', async () => {
  let calls = 0;
  const ct = new CardText(() => {}, async () => {
    calls++;
    return 'I cannot do that';
  });
  const item = opsItem();
  ct.apply({ ...item });
  await new Promise((r) => setImmediate(r));
  const again = ct.apply({ ...item });
  assert.equal(again.headline, firstSentence(SUMMARY));
  assert.equal(calls, 1);
});

test('generate: false (a situation card) never calls the model; a builder-set headline stays', () => {
  const ct = new CardText(() => {}, async () => assert.fail('no model call'));
  const pr: AttentionItem = { ...opsItem(), id: 'pr:x', kind: 'pr', delivery: null, summary: 'PR #77 re-checks cards. Checks pass; please check the conflict with #74 before merging.', headline: 'PR #77 re-checks cards; checks pass.' };
  const out = ct.apply(pr, { generate: false });
  assert.equal(out.headline, 'PR #77 re-checks cards; checks pass.');
  assert.equal(out.check, 'Checks pass; please check the conflict with #74 before merging.');
});

// The user's screenshot (2026-11-25): a PR card whose situation, Shephrd's own one-liner and already its headline,
// ended on its next step; that step came back under the media strip as "⚠ Check the media, then merge."
test("a situation card's own next step is not lifted into a Check line", () => {
  const ct = new CardText(() => {}, async () => assert.fail('no model call'));
  const situation = '#175 makes agents attach screenshots or recordings to their work. No review yet. Check the media, then merge.';
  const pr: AttentionItem = { ...opsItem(), id: 'pr:https://github.com/o/r/pull/175', kind: 'pr', delivery: null, summary: situation, headline: situation };
  const out = ct.apply(pr, { generate: false });
  assert.equal(out.headline, situation);
  assert.equal(out.check, null);
  // A Check line the agent's own words carry (a delivery's details) still shows on such a card.
  const done: AttentionItem = { ...opsItem(), headline: SUMMARY };
  assert.match(ct.apply(done, { generate: false }).check ?? '', /^Not verified: TestFlight processing status/);
});

test('prompt and secret cards are left alone', () => {
  const ct = new CardText(() => {}, async () => assert.fail('no model call'));
  const item = { ...opsItem(), secret: { id: 's' } as unknown as AttentionItem['secret'] };
  assert.equal(ct.apply(item).headline, undefined);
});

test('parseReply: the first JSON object, null check words dropped', () => {
  assert.deepEqual(parseReply('{"headline":"A.","check":"null"}'), { headline: 'A.', check: null });
  assert.equal(parseReply('{"check":"x"}'), null);
  assert.equal(parseReply('no json'), null);
});

test('headline is read from report_to_workspace delivered and ask_decision bodies', () => {
  const d = readDelivery({ summary: SUMMARY, link: 'https://x.test', headline: '  Build 25 is up.  ' }, 'ops', 'ws:t1', 1);
  assert.equal(d.headline, 'Build 25 is up.');
  assert.equal(readDelivery({ summary: SUMMARY, link: 'https://x.test' }, 'ops', 'ws:t1', 1).headline, null);
  const q = readDecision({ question: 'Which store?', context: 'Long benchmark notes…', headline: 'Postgres is fast enough and already running. Pick one.' });
  assert.equal(q.headline, 'Postgres is fast enough and already running. Pick one.');
});
