import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { MemoryPage } from '@shephrd/shared';
import { config } from '../config.ts';
import { localOnly } from '../http/guard.ts';
import { db } from '../store/db.ts';
import { deleteMemory, listMemories, MergedMemoryError } from './browse.ts';
import { consolidate, DIGEST_MIN } from './consolidate.ts';
import { agentMemoryBlock, sessionMemoryBlock } from './inject.ts';
import { learnDecision, learnFromMessage, learnPlaybookChange } from './learn.ts';
import { KICKOFF } from '../workspace-agent/routes.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { backfill, GLOBAL, memoriesOf, recall, remember } from './memory.ts';
import { memoryRouter } from './routes.ts';

/** Settings → Memory on the server: the paged list (browse.ts), a delete that forgets for good, and the routes. */

const DAY = 86_400_000;
const ws = () => `ws-br-${randomUUID().slice(0, 8)}`;
const meta = (id: number) => db.prepare(`SELECT status FROM memory_meta WHERE id = ?`).get(id) as { status: string } | undefined;
const rowsWith = (word: string) => Number((db.prepare(`SELECT count(*) AS n FROM memory WHERE text LIKE ?`).get(`%${word}%`) as { n: number }).n);
/** The word's letters anywhere in the FTS index's own segments (its first letter may be shared with the term before it). */
const indexHas = (word: string) => (db.prepare(`SELECT block FROM memory_data`).all() as { block: Uint8Array }[]).some((r) => Buffer.from(r.block).includes(word.slice(2)));
/** A made-up word no other test wrote. The x keeps the stemmer off its end. */
const rare = () => `zq${randomUUID().replace(/[^a-f]/g, '').padEnd(6, 'b').slice(0, 10)}${Date.now().toString(36)}x`;
const fakeToken = () => `gh${'p_'}${'A1b2C3d4'.repeat(5)}`;

describe('listMemories', () => {
  it('pages newest first with a cursor that survives ties and new rows', () => {
    const w = ws();
    const at = Date.now() - DAY;
    // Five in the same millisecond, then two older ones.
    const ids = Array.from({ length: 5 }, (_, i) => remember({ kind: 'note', ref: `n${i}`, workspaceId: w, text: `entry ${['red', 'green', 'blue', 'amber', 'violet'][i]} apple`, ts: at })!);
    const older = [1, 2].map((d) => remember({ kind: 'note', ref: `o${d}`, workspaceId: w, text: `older entry ${d === 1 ? 'yesterday' : 'before'} pear`, ts: at - d * DAY })!);
    const seen: number[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const p = listMemories({ workspaceId: w, limit: 3, before });
      seen.push(...p.entries.map((e) => e.id));
      if (page === 0) {
        assert.equal(p.total, 7);
        // Something newer lands between two pages: the cursor doesn't move.
        remember({ kind: 'note', ref: 'new', workspaceId: w, text: 'something brand new arrives' });
      }
      if (!p.nextBefore) break;
      before = p.nextBefore;
    }
    assert.deepEqual(seen, [...ids.reverse(), ...older]);
  });

  it('filters by Workspace, kind and every word of the search; wildcards are plain characters', () => {
    const w = ws();
    const a = remember({ kind: 'fact', ref: 'a', workspaceId: w, text: 'Staging runs on Railway at 100% capacity' })!;
    const b = remember({ kind: 'preference', ref: 'b', workspaceId: w, text: 'Never deploy staging on Fridays' })!;
    const g = remember({ kind: 'preference', ref: 'g', workspaceId: GLOBAL, text: `Global rule about staging ${w}` })!;
    const ids = (o: Parameters<typeof listMemories>[0]) => listMemories(o).entries.map((e) => e.id).sort((x, y) => x - y);
    assert.deepEqual(ids({ workspaceId: w }), [a, b]);
    assert.deepEqual(ids({ workspaceId: w, kind: 'fact' }), [a]);
    assert.deepEqual(ids({ workspaceId: w, q: 'STAGING' }), [a, b]);
    assert.deepEqual(ids({ workspaceId: w, q: 'fri stag' }), [b]);
    assert.deepEqual(ids({ workspaceId: w, q: '100%' }), [a]);
    assert.deepEqual(ids({ workspaceId: w, q: '%_%' }), []);
    assert.deepEqual(ids({ workspaceId: GLOBAL, q: w }), [g]);
    assert.deepEqual(ids({ q: w }), [g], 'without a Workspace, all of them');
  });

  it('lists active memories; stale ones on request, merged ones never', () => {
    const w = ws();
    const old = remember({ kind: 'preference', ref: 'a', workspaceId: w, text: 'Always use npm for installs in the lumen repo.', ts: Date.now() - DAY })!;
    const neu = remember({ kind: 'preference', ref: 'b', workspaceId: w, text: 'Always use pnpm for installs in the lumen repo.' })!;
    const stale = remember({ kind: 'note', ref: 'n', workspaceId: w, text: 'Reminder added: water the plants', ts: Date.now() - 80 * DAY })!;
    consolidate({ workspaceId: w });
    assert.equal(meta(old)!.status, 'merged');
    assert.equal(meta(stale)!.status, 'stale');
    assert.deepEqual(listMemories({ workspaceId: w }).entries.map((e) => [e.id, e.stale, e.folded]), [[neu, false, 1]]);
    assert.deepEqual(listMemories({ workspaceId: w, stale: true }).entries.map((e) => [e.id, e.stale]), [[neu, false], [stale, true]]);
  });

  it('never shows a secret, even one stored before redaction', () => {
    const w = ws();
    const id = remember({ kind: 'note', ref: 'r', workspaceId: w, text: 'deploy token placeholder' })!;
    // exec: past the database layer's own redaction, as an old row would be.
    db.exec(`UPDATE memory SET text = 'deploy token is ${fakeToken()}' WHERE rowid = ${id}`);
    const text = listMemories({ workspaceId: w }).entries[0]!.text;
    assert.ok(!text.includes(fakeToken()) && text.includes('[redacted]'), text);
  });
});

/**
 * Words whose hash vector (embed.ts) overlaps "Staging runs on Railway." enough that `recall` lists that fact as a weak
 * second hit (about 1 random word in 300 does, found by scanning). A random word made the test fail now and then.
 */
const COLLIDING = ['zqbfcceabcafmyanw42lx', 'zqeccedbacafmyanw5j6x', 'zqfafbcdfafcmyanw65ox'];

describe('deleteMemory', () => {
  for (const fixed of [undefined, ...COLLIDING]) it(`is gone from the list, recall, both injections, the FTS index and the vectors; others stay (${fixed ?? 'random word'})`, async () => {
    const w = ws();
    const word = fixed ?? rare();
    const id = remember({ kind: 'preference', ref: 'chat', workspaceId: w, text: `Always name the google login module ${word}.` })!;
    const other = remember({ kind: 'fact', ref: 'x', workspaceId: w, text: 'Staging runs on Railway.' })!;
    // A refresh rewrites the row, so an older copy of its terms sits in the index too.
    remember({ kind: 'preference', ref: 'chat', workspaceId: w, text: `always name the google login module ${word}` });
    // Exactly one row holds the word (the refresh did not add a copy). A weak match on `other` may rank after it.
    assert.equal(recall(`google login module ${word}`, w, 5).filter((h) => h.text.includes(word)).length, 1);
    assert.match(await agentMemoryBlock('google login module', w), new RegExp(word));
    assert.ok(indexHas(word), 'the probe finds an indexed word');

    assert.deepEqual(deleteMemory(id), { removed: [id] });
    assert.deepEqual(listMemories({ workspaceId: w, stale: true }).entries.map((e) => e.id), [other]);
    assert.ok(!recall(`google login module ${word}`, w, 5).some((h) => h.text.includes(word)));
    assert.doesNotMatch(await agentMemoryBlock(`google login module ${word}`, w), new RegExp(word));
    assert.doesNotMatch(await sessionMemoryBlock(`google login module ${word}`, w), new RegExp(word));
    assert.equal(memoriesOf('preference', 'chat', w, 0).length, 0);
    assert.equal(meta(id), undefined, 'the row with the vector');
    assert.equal(indexHas(word), false);
    assert.equal(deleteMemory(id), null, 'a second delete finds nothing');
    db.exec(`INSERT INTO memory (memory) VALUES ('integrity-check')`);
  });

  it('takes what was folded into it, however deep, and leaves a tombstone without text', () => {
    const w = ws();
    const word = rare();
    const now = Date.now();
    // Six old reports fold into a digest; one of them has a near-duplicate folded into it first.
    const steps = ['ssh tunnel', 'box image', 'PR opened #77', 'tests green', 'docs', 'merged #77'];
    const reports = steps.map((s, i) => remember({ kind: 'report', ref: 's2', workspaceId: w, text: `"cloud" reports: step ${i} ${s} ${i ? '' : word}`, ts: now - (40 - i) * DAY })!);
    const dup = remember({ kind: 'report', ref: 's2', workspaceId: w, text: `"cloud" reports: step 0 ssh tunnel ${word} extra`, ts: now - 41 * DAY })!;
    db.prepare(`UPDATE memory_meta SET status = 'merged', merged_into = ? WHERE id = ?`).run(reports[0]!, dup);
    assert.equal(reports.length, DIGEST_MIN);
    assert.equal(consolidate({ workspaceId: w, now }).digests, 1);
    const digest = listMemories({ workspaceId: w }).entries;
    assert.deepEqual(digest.map((e) => [e.kind, e.folded]), [['note', 7]]);

    assert.throws(() => deleteMemory(reports[0]!), MergedMemoryError);
    const out = deleteMemory(digest[0]!.id)!;
    assert.deepEqual(out.removed, [...reports, dup, digest[0]!.id].sort((a, b) => a - b));
    assert.equal(rowsWith(word), 0);
    assert.equal(indexHas(word), false);
    const left = db.prepare(`SELECT * FROM memory_forgotten WHERE workspace_id = ?`).all(w) as Record<string, unknown>[];
    assert.equal(left.length, 8);
    for (const t of left) {
      assert.deepEqual(Object.keys(t), ['workspace_id', 'kind', 'hash', 'id', 'at']);
      assert.equal((t.hash as Uint8Array).byteLength, 32);
    }
    assert.deepEqual(consolidate({ workspaceId: w, now }), { merged: 0, digests: 0, stale: 0 });
  });

  it('takes a second copy of the same wording, and a longer text that only starts the same stays', () => {
    const w = ws();
    const a = remember({ kind: 'note', ref: 'a', workspaceId: w, text: 'Twin memory about the harbour' })!;
    // A copy from before deduping: a text row that backfill indexed on its own.
    db.prepare(`INSERT INTO memory (text, kind, ref, workspace_id, ts) VALUES (?, ?, ?, ?, ?)`).run('twin memory about the harbour!', 'note', 'b', w, 5);
    backfill();
    assert.equal(listMemories({ workspaceId: w }).total, 2);
    assert.equal(deleteMemory(a)!.removed.length, 2);

    const long = 'harbour crane schedule '.repeat(30);
    const one = remember({ kind: 'note', ref: 'a', workspaceId: w, text: `${long} ends with apples` })!;
    db.prepare(`INSERT INTO memory (text, kind, ref, workspace_id, ts) VALUES (?, ?, ?, ?, ?)`).run(`${long} ends with pears`, 'note', 'b', w, 5);
    backfill();
    assert.deepEqual(deleteMemory(one)!.removed, [one]);
    assert.match(listMemories({ workspaceId: w }).entries[0]!.text, /pears/);
  });

  it('does not come back by itself: the same event, a re-index, another process starting; only the user saying it again', () => {
    const w = ws();
    const word = rare();
    const text = `Always deploy ${word} from the main branch.`;
    const id = remember({ kind: 'preference', ref: 'chat', workspaceId: w, text })!;
    deleteMemory(id);
    assert.equal(remember({ kind: 'preference', ref: 'other', workspaceId: w, text: `always deploy ${word} from the main branch` }), null);
    assert.ok(remember({ kind: 'preference', ref: 'chat', workspaceId: ws(), text }), 'another Workspace is its own');

    // A text row without its index row (an older server wrote it): the backfill drops it, here and at a server start.
    const orphan = () => db.prepare(`INSERT INTO memory (text, kind, ref, workspace_id, ts) VALUES (?, 'preference', 'chat', ?, 1)`).run(text, w);
    orphan();
    backfill();
    assert.equal(listMemories({ workspaceId: w, stale: true }).total, 0);
    assert.equal(memoriesOf('preference', 'chat', w, 0).length, 0);
    orphan();
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `await import(${JSON.stringify(new URL('./memory.ts', import.meta.url).href)})`], {
      env: { ...process.env, SHEPHRD_DATA_DIR: config.dataDir },
    });
    assert.equal(memoriesOf('preference', 'chat', w, 0).length, 0);

    assert.equal(learnFromMessage(w, text), 1, 'said again, learned again');
    assert.equal(listMemories({ workspaceId: w }).total, 1);
  });

  it('blocks that wording only, not one that differs by a number or a small word', () => {
    const w = ws();
    deleteMemory(remember({ kind: 'report', ref: 's', workspaceId: w, text: 'Step 2 of the rollout failed' })!);
    assert.ok(remember({ kind: 'report', ref: 's', workspaceId: w, text: 'Step 3 of the rollout failed' }));
  });

  it('a decision or playbook rule the user makes again is learned again', () => {
    const w = ws();
    const rule = { id: 'pbc_1', op: 'append-rule' as const, workspaceId: w, section: 'Merging', rule: 'Never merge on red CI', undoneBy: null };
    deleteMemory(learnPlaybookChange(rule)!);
    assert.ok(learnPlaybookChange({ ...rule, id: 'pbc_2' }));
    const card = { id: 'req_1', workspaceId: w, text: 'Which cache?', prompt: null, status: 'done' as const, sessions: [], prs: [], createdAt: 0, updatedAt: 0,
      chat: { kind: 'decision' as const, question: 'Which cache?', refs: [], anchor: { paneId: 'p', at: 0, messageId: null }, choices: [{ key: 'a', label: 'SQLite' }], chosen: 'a' } };
    deleteMemory(learnDecision(card)!);
    assert.ok(learnDecision({ ...card, id: 'req_2' }));
  });

  it('zeroes the text in the database file, not only unlinks the row', () => {
    // A process and a database of its own: other test files hold the shared one, so its WAL can't be emptied at will.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-file-'));
    const script = `
      const at = (p) => import(new URL(p, ${JSON.stringify(import.meta.url)}).href);
      const [fs, { db }, { remember }, { deleteMemory }] = [await import('node:fs'), await at('../store/db.ts'), await at('./memory.ts'), await at('./browse.ts')];
      const held = () => { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return fs.readFileSync(${JSON.stringify(path.join(dir, 'shephrd.db'))}).includes('xylozebraquux'); };
      const ids = ['first', 'xylozebraquux', 'last'].map((x) => remember({ kind: 'note', ref: x, workspaceId: 'w', text: x + ' plan ' + 'pad '.repeat(40) }));
      const before = held();
      deleteMemory(ids[1]);
      console.log(JSON.stringify([before, held()]));`;
    try {
      const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { env: { ...process.env, SHEPHRD_DATA_DIR: dir }, encoding: 'utf8' });
      assert.deepEqual(JSON.parse(out), [true, false]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Shephrd's own prompts are not the user saying it again", () => {
    const w = ws();
    assert.equal(learnFromMessage(w, KICKOFF), 0, 'every auto-started agent gets this');
    for (const tag of ['report', 'reminder', 'shephrd', 'prodwatch', 'from the Supervisor'] as const) assert.equal(learnFromMessage(w, systemTurn(tag, 'Never merge anything here yourself.')), 0, tag);
    assert.equal(learnFromMessage(w, '[shephrd approval] The user approved the step you handed them.'), 0);
  });

  it('a row from before redaction, deleted, also blocks its redacted copy', () => {
    const w = ws();
    const id = remember({ kind: 'note', ref: 'r', workspaceId: w, text: 'deploy token placeholder' })!;
    db.exec(`UPDATE memory SET text = 'deploy token is ${fakeToken()} for staging' WHERE rowid = ${id}`);
    deleteMemory(id);
    assert.equal(remember({ kind: 'note', ref: 'r', workspaceId: w, text: `deploy token is ${fakeToken()} for staging` }), null);
  });

  it('never gives a deleted id to a new memory', () => {
    const w = ws();
    const id = remember({ kind: 'note', ref: 'a', workspaceId: w, text: 'the highest row of all' })!;
    deleteMemory(id);
    assert.ok(remember({ kind: 'note', ref: 'b', workspaceId: w, text: 'something else entirely' })! > id);
  });
});

describe('the routes, behind the guard', () => {
  let server: http.Server;
  let base = '';
  before(async () => {
    const app = express();
    app.use('/api', localOnly, memoryRouter());
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/memory`;
  });
  after(() => server.close());

  it('GET pages and filters; a bad kind or cursor is a 400', async () => {
    const w = ws();
    for (let i = 0; i < 3; i++) remember({ kind: 'note', ref: `n${i}`, workspaceId: w, text: `route entry ${10 + i}`, ts: 1000 + i });
    const get = async (q: string) => (await (await fetch(`${base}?workspaceId=${w}&${q}`)).json()) as MemoryPage;
    const first = await get('limit=2');
    assert.deepEqual(first.entries.map((e) => e.text), ['route entry 12', 'route entry 11']);
    assert.equal(first.total, 3);
    const rest = await get(`limit=2&before=${first.nextBefore}`);
    assert.deepEqual(rest.entries.map((e) => e.text), ['route entry 10']);
    assert.equal(rest.nextBefore, null);
    assert.equal((await get('limit=nonsense&kind=note&q=entry')).entries.length, 3);
    assert.ok(((await (await fetch(`${base}?workspaceId=`)).json()) as MemoryPage).entries.every((e) => e.workspaceId === ''));
    assert.equal((await fetch(`${base}?kind=nope`)).status, 400);
    assert.equal((await fetch(`${base}?kind=toString`)).status, 400);
    assert.equal((await fetch(`${base}?before=yesterday`)).status, 400);
  });

  it('DELETE needs X-Shephrd; 404 for an id that is not there, 409 for a merged one', async () => {
    const w = ws();
    const del = (id: number | string, headers: Record<string, string> = { 'x-shephrd': '1' }) => fetch(`${base}/${id}`, { method: 'DELETE', headers });
    const old = remember({ kind: 'preference', ref: 'a', workspaceId: w, text: 'Always use npm for installs in the lumen repo.', ts: Date.now() - DAY })!;
    const id = remember({ kind: 'preference', ref: 'b', workspaceId: w, text: 'Always use pnpm for installs in the lumen repo.' })!;
    assert.equal((await del(id, {})).status, 403);
    assert.equal((await del(id, { 'x-shephrd': '1', origin: 'https://evil.example' })).status, 403);
    assert.equal(listMemories({ workspaceId: w }).total, 1);
    assert.equal((await del(old)).status, 409);
    const ok = await del(id);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { removed: [old, id] });
    assert.equal((await del(id)).status, 404);
    assert.equal((await del('1;drop')).status, 404);
  });
});
