import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db } from '../store/db.ts';
import { cosine, fingerprint, hashEmbed, stem } from './embed.ts';
import { decisionMemory, distilMessage, outcomeMemory, playbookMemory } from './distil.ts';
import { forget, GLOBAL, memoriesOf, recall, remember } from './memory.ts';
import { consolidate, DIGEST_MIN } from './consolidate.ts';
import { agentMemoryBlock, AGENT_BUDGET, sessionMemoryBlock } from './inject.ts';
import { learnDecision, learnFromMessage, learnPlaybookChange } from './learn.ts';
import { ollamaConfig } from './ollama.ts';

const DAY = 86_400_000;
const ws = () => `ws-mem-${randomUUID().slice(0, 8)}`;
const status = (id: number) => (db.prepare(`SELECT status FROM memory_meta WHERE id = ?`).get(id) as { status: string }).status;
// Built at runtime so no secret-shaped literal sits in the repo.
const fakeToken = () => `gh${'p_'}${'A1b2C3d4'.repeat(5)}`;

test('embed: stems, concepts and cosine', () => {
  assert.equal(stem('worktrees'), 'worktree');
  assert.equal(stem('deploying'), 'deploy');
  const a = hashEmbed('fix the Google sign-in redirect');
  const b = hashEmbed('OAuth login loop after authentication');
  const c = hashEmbed('weekly status email for the client');
  assert.ok(cosine(a, a) > 0.999);
  assert.ok(cosine(a, b) > cosine(a, c), 'auth words share a concept');
  assert.equal(fingerprint('Always use pnpm.'), fingerprint('always   USE pnpm'));
});

test('distil: preferences, decisions and facts from a message; questions, reports and secrets skipped', () => {
  const out = distilMessage(
    [
      'Hey, can you look at the login bug?',
      'Keep replies short, three lines at most.',
      "Let's go with RevenueCat for subscriptions.",
      'Staging runs on Railway.',
      `Never paste ${fakeToken()} anywhere.`,
      'Should we always squash?',
    ].join('\n'),
  );
  assert.deepEqual(
    out.map((d) => d.kind),
    ['preference', 'decision', 'fact'],
  );
  assert.ok(out.every((d) => !d.text.includes('[redacted]')));
  assert.deepEqual(distilMessage('[report] "x" reports [done]: always run tests from now on'), []);
  assert.deepEqual(distilMessage('Re: Merge? (approval ask:abc) — squash'), []);
  assert.equal(decisionMemory('Merge method?', 'squash', 'Squash merge')?.text, 'Decided "Merge method?": Squash merge');
  assert.equal(playbookMemory('Never merge without green CI', 'Merging')?.kind, 'preference');
  assert.match(outcomeMemory('Merged PR #1', 'fix login', null)!.text, /Merged PR #1 for "fix login"/);
});

test('remember: same wording refreshes one row; secrets are redacted; scoped by Workspace plus global', () => {
  const w = ws();
  const a = remember({ kind: 'note', ref: 'r1', workspaceId: w, text: 'The nightly build uses xcodebuild.', ts: Date.now() - 5 * DAY })!;
  const b = remember({ kind: 'note', ref: 'r1', workspaceId: w, text: 'the nightly build uses xcodebuild' })!;
  assert.equal(a, b);
  assert.ok(memoriesOf('note', 'r1', w, Date.now() - DAY).length === 1, 'refresh moves the FTS ts too');

  const s = remember({ kind: 'note', ref: 'r2', workspaceId: w, text: `deploy token is ${fakeToken()}` })!;
  const stored = (db.prepare(`SELECT text FROM memory WHERE rowid = ?`).get(s) as { text: string }).text;
  assert.ok(!stored.includes(fakeToken()) && stored.includes('[redacted]'));

  remember({ kind: 'preference', ref: 'g', workspaceId: GLOBAL, text: 'Always answer in British English spelling.' });
  remember({ kind: 'note', ref: 'other', workspaceId: ws(), text: 'xcodebuild nightly build in another workspace' });
  const hits = recall('xcodebuild nightly', w, 5);
  assert.ok(hits.every((h) => h.workspaceId === w || h.workspaceId === GLOBAL));
  assert.equal(hits[0]!.ref, 'r1');
  assert.ok(recall('British spelling', w, 3).some((h) => h.ref === 'g'), 'global memories reach every Workspace');
  // The MemoryHit shape the recall tool has always returned.
  for (const k of ['kind', 'ref', 'workspaceId', 'text', 'ts', 'score']) assert.ok(k in hits[0]!);
});

test('remember: a newer near-identical preference supersedes the older one', () => {
  const w = ws();
  const old = remember({ kind: 'preference', ref: 'a', workspaceId: w, text: 'Always use npm for installs in the capacitr repo.', ts: Date.now() - 90 * DAY })!;
  const neu = remember({ kind: 'preference', ref: 'b', workspaceId: w, text: 'Always use pnpm for installs in the capacitr repo.' })!;
  assert.equal(status(old), 'merged');
  const hits = recall('package manager installs capacitr', w, 5);
  assert.equal(hits[0]!.ref, 'b');
  assert.ok(!hits.some((h) => h.ref === 'a'));
  assert.equal(status(neu), 'active');
});

test('forget and playbook changes: a rule added is a preference, removed is stale', () => {
  const w = ws();
  const id = learnPlaybookChange({ id: 'pbc_1', op: 'append-rule', workspaceId: w, section: 'Merging', rule: 'Never merge on red CI', undoneBy: null })!;
  assert.ok(id);
  assert.equal(status(id), 'active');
  assert.equal(learnPlaybookChange({ id: 'pbc_2', op: 'remove-rule', workspaceId: w, section: 'Merging', rule: 'Never merge on red CI', undoneBy: null }), 1);
  assert.equal(status(id), 'stale');
  assert.equal(forget(w, 'preference', 'nothing like this'), 0);
});

test('learn: decisions and messages become durable memories', () => {
  const w = ws();
  assert.equal(learnFromMessage(w, 'From now on, open every PR as a draft. What is up?'), 1);
  const id = learnDecision({
    id: 'req_x',
    workspaceId: w,
    text: 'Which cache?',
    prompt: null,
    status: 'done',
    sessions: [],
    prs: [],
    createdAt: 0,
    updatedAt: 0,
    chat: { kind: 'decision', question: 'Which cache for sessions?', refs: [], anchor: { paneId: 'p', at: 0, messageId: null }, choices: [{ key: 'a', label: 'SQLite' }], chosen: 'a' },
  })!;
  assert.ok(id);
  assert.match(recall('cache for sessions', w, 1)[0]!.text, /Decided "Which cache for sessions\?": SQLite/);
});

test('consolidate: duplicate reports merge, old report runs are digested, unused old notes go stale', () => {
  const w = ws();
  const now = Date.now();
  const d1 = remember({ kind: 'report', ref: 's1', workspaceId: w, text: '"perf" reports [progress]: profiling the Overview page standups', ts: now - 2 * DAY })!;
  const d2 = remember({ kind: 'report', ref: 's1', workspaceId: w, text: '"perf" reports [progress]: profiling the Overview page standups now', ts: now - DAY })!;
  const olds = Array.from({ length: DIGEST_MIN }, (_, i) =>
    remember({ kind: 'report', ref: 's2', workspaceId: w, text: `"cloud" reports [progress]: step ${i} ${['ssh tunnel', 'box image', 'PR opened #77', 'tests green', 'docs', 'merged #77'][i]}`, ts: now - (40 - i) * DAY })!,
  );
  const stale = remember({ kind: 'note', ref: 'n', workspaceId: w, text: 'Reminder added: water the plants', ts: now - 80 * DAY })!;
  const r = consolidate({ workspaceId: w, now });
  assert.ok(r.merged >= 1, JSON.stringify(r));
  assert.equal(status(d1), 'merged');
  assert.equal(status(d2), 'active');
  assert.equal(r.digests, 1);
  assert.ok(olds.every((id) => status(id) === 'merged'));
  const digest = recall('cloud ssh box image', w, 3).find((h) => h.ref === 's2')!;
  assert.match(digest.text, /^Digest of 6 updates on s2/);
  assert.match(digest.text, /merged #77/);
  assert.equal(status(stale), 'stale');
  // Idempotent.
  assert.deepEqual(consolidate({ workspaceId: w, now }), { merged: 0, digests: 0, stale: 0 });
});

test('inject: the agent block carries standing preferences and relevant memories under budget; briefs skip the request itself', async () => {
  const w = ws();
  assert.doesNotMatch(await agentMemoryBlock('anything at all', w), /Related to this message/);
  remember({ kind: 'preference', ref: 'chat', workspaceId: w, text: 'Keep replies to me short, three lines max.' });
  for (let i = 0; i < 30; i++) remember({ kind: 'outcome', ref: `o${i}`, workspaceId: w, text: `Merged PR #${300 + i} "Fix login redirect variant ${i}" from "login-${i}" for the Google sign-in loop with a long tail of words ${'x'.repeat(i)}` });
  const block = await agentMemoryBlock('the google login redirect loop is back', w);
  assert.ok(block.length <= AGENT_BUDGET, `${block.length}`);
  assert.match(block, /Standing preferences:\n- \[preference/);
  assert.match(block, /Related to this message:\n- \[outcome/);

  remember({ kind: 'request', ref: 'req_me', workspaceId: w, text: 'Fix the Google login redirect loop' });
  const brief = await sessionMemoryBlock('Fix the Google login redirect loop', w, ['req_me']);
  assert.match(brief, /^\n\nShephrd's memory of related earlier work/);
  assert.ok(!brief.includes('req_me'));
  assert.equal(await sessionMemoryBlock('quantum chromodynamics lecture notes', w), '');
});

test('ollama: off by default, loopback only', () => {
  assert.equal(ollamaConfig({}), null);
  assert.deepEqual(ollamaConfig({ SHEPHRD_MEMORY_EMBEDDINGS: 'ollama' }), { url: 'http://127.0.0.1:11434', model: 'nomic-embed-text' });
  assert.equal(ollamaConfig({ SHEPHRD_MEMORY_EMBEDDINGS: 'ollama', SHEPHRD_OLLAMA_URL: 'https://embed.example.com' }), null);
});
