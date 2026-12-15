import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// A throwaway shephrd.db: the store opens it on import.
process.env.SHEPHRD_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'shephrd-records-'));
const r = await import('./session-records.ts');

test('shortenTitle: 2–4 words, label and filler dropped', () => {
  assert.equal(r.shortenTitle('Feature: add a prompt-enrichment step to spawn_session'), 'Prompt-enrichment step');
  assert.equal(r.shortenTitle('Image viewer: caption, Esc, tap-out'), 'Image viewer');
  assert.equal(r.shortenTitle('Share links staging'), 'Share links staging');
  assert.equal(r.shortenTitle('Draft persistence across app restarts and crashes'), 'Draft persistence across app');
  assert.equal(r.shortenTitle('the'), 'The');
  assert.ok(r.shortenTitle('Extraordinarily-long-unbroken-title-without-any-spaces-at-all-really').length <= 80);
  assert.equal(r.resolveShortName('Whatever the title', '  Pager   top right '), 'Pager top right');
});

test('record: opened, closed with its PR, found by tab id and by closed id', () => {
  r.recordOpened({ id: 'w1:t64', workspaceId: 'w1', title: 'Image viewer: caption, Esc, tap-out', branch: 'feat/image-viewer-1a2b', requestId: 'req1' });
  let rec = r.getRecord('w1:t64')!;
  assert.equal(rec.shortName, 'Image viewer');
  assert.equal(rec.closedAt, null);
  r.recordClosedAs({ id: 'w1:t64', workspaceId: 'w1', title: 'x', branch: null, requestId: null, closedId: 'cs_abcd1234', closedAt: 5000, prs: [{ url: 'https://github.com/o/r/pull/9', number: 9, title: 'feat: viewer' }] });
  rec = r.getRecord('cs_abcd1234')!;
  assert.equal(rec.id, 'w1:t64');
  assert.equal(rec.shortName, 'Image viewer');
  assert.equal(rec.closedAt, 5000);
  assert.equal(rec.prs[0]!.number, 9);
  assert.equal(rec.branch, 'feat/image-viewer-1a2b');
});

test('a tab never recorded at spawn gets its record when it closes; unknown ids are left out', () => {
  r.recordClosedAs({ id: 'w1:t70', workspaceId: 'w1', title: 'Hand-opened Project', branch: null, requestId: null, closedId: 'cs_zz', closedAt: 1, prs: [] });
  const out = r.recordsFor(['w1:t70', 'nope', 'cs_zz'], (id) => (id === 'nope' ? null : null));
  assert.deepEqual(Object.keys(out).sort(), ['cs_zz', 'w1:t70']);
  assert.equal(out['w1:t70']!.shortName, 'Hand-opened Project');
});

test('reopening records the new tab with the same name and clears the closed state', () => {
  r.recordOpened({ id: 'w1:t80', workspaceId: 'w1', title: 'Pager', shortName: 'Pager top right', branch: 'feat/p', requestId: null });
  r.recordClosedAs({ id: 'w1:t80', workspaceId: 'w1', title: 'Pager', branch: 'feat/p', requestId: null, closedId: 'cs_p', closedAt: 9, prs: [] });
  r.recordOpened({ id: 'w1:t81', workspaceId: 'w1', title: 'Pager', shortName: r.getRecord('cs_p')!.shortName, branch: 'feat/p', requestId: null });
  assert.equal(r.getRecord('w1:t81')!.shortName, 'Pager top right');
  assert.equal(r.getRecord('w1:t81')!.closedAt, null);
});

test('records survive a server restart (a new process reads the same db)', async () => {
  const dir = process.env.SHEPHRD_DATA_DIR!;
  const script = `process.env.SHEPHRD_DATA_DIR=${JSON.stringify(dir)};const r=await import(${JSON.stringify(new URL('./session-records.ts', import.meta.url).href)});console.log(JSON.stringify(r.getRecord('cs_abcd1234')));`;
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  const rec = JSON.parse(out.trim().split('\n').pop()!);
  assert.equal(rec.shortName, 'Image viewer');
  assert.equal(rec.closedAt, 5000);
});
