import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DataSource } from '@shephrd/shared';
import { createJournalAdapter } from './shephrd-journal.ts';
import { loadAdapters } from './registry.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const BURST = fs.readFileSync(path.join(here, 'fixtures', 'journal-burst.jsonl'), 'utf8');
const T0 = Date.parse('2026-12-05T10:00:00Z');
const src = { id: 's', workspaceId: 'w', kind: 'shephrd-journal' } as DataSource;

test('the journal adapter reads the SYSTEM unit, since a first-scan lookback, and groups errors by signature', async () => {
  const calls: string[][] = [];
  const adapter = createJournalAdapter(async (args) => (calls.push(args), BURST));
  const res = await adapter.scan({ source: src, cursor: null, now: T0 });

  assert.deepEqual(calls[0]!.slice(0, 2), ['-u', 'shephrd']);
  assert.ok(!calls[0]!.includes('--user'));
  assert.ok(calls[0]!.includes(`--since=@${Math.floor((T0 - 15 * 60_000) / 1000)}`));
  assert.equal(res.cursor, 's=abc;i=40');
  assert.equal(res.errorCount, 13);
  assert.equal(res.signals.length, 2, '12 upstream errors with varying numbers/ids/lines are one group; the crash is another');
  const upstream = res.signals.find((s) => s.signature.includes('fetchUpstream'))!;
  assert.equal(upstream.count, 12);
  assert.equal(upstream.crash, false);
  const crash = res.signals.find((s) => s.crash)!;
  assert.equal(crash.severity, 'high');
  assert.match(crash.signature, /at Fleet\.refresh \(fleet\.ts\)$/);
});

test('later scans resume after the cursor', async () => {
  const calls: string[][] = [];
  const adapter = createJournalAdapter(async (args) => (calls.push(args), ''));
  const res = await adapter.scan({ source: src, cursor: 's=abc;i=40', now: T0 });
  assert.ok(calls[0]!.includes('--after-cursor=s=abc;i=40'));
  assert.ok(!calls[0]!.some((a) => a.startsWith('--since')));
  assert.deepEqual(res, { signals: [], cursor: 's=abc;i=40', errorCount: 0 });
});

test('evidence is redacted and capped before it leaves the adapter', async () => {
  const adapter = createJournalAdapter(async () => BURST + JSON.stringify({ MESSAGE: `Error: ${'x'.repeat(5000)}`, PRIORITY: '3', __CURSOR: 'c' }) + '\n');
  const res = await adapter.scan({ source: src, cursor: null, now: T0 });
  const text = JSON.stringify(res);
  assert.ok(!text.includes('sk-test-123'), 'API key value');
  assert.ok(!text.includes('abcDEF123456tokenvalue'), 'bearer token');
  assert.match(text, /OPENAI_API_KEY=\[redacted\]/);
  for (const s of res.signals) for (const e of s.evidence) assert.ok(e.length <= 400);
});

test('non-error lines and junk are ignored; binary MESSAGE arrays decode', async () => {
  const adapter = createJournalAdapter(async () =>
    ['not json', JSON.stringify({ MESSAGE: 'all fine', PRIORITY: '6' }), JSON.stringify({ MESSAGE: [...Buffer.from('Error: bytes')], PRIORITY: '3' })].join('\n'),
  );
  const res = await adapter.scan({ source: src, cursor: null, now: T0 });
  assert.equal(res.errorCount, 1);
  assert.equal(res.signals[0]!.signature, 'Error: bytes');
});

test('the registry loads every adapter file by directory glob, and skips its own helpers', async () => {
  const reg = await loadAdapters();
  assert.ok(reg.has('shephrd-journal'));
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'pw-adapters-'));
  fs.writeFileSync(path.join(dir, 'fake.ts'), `export const adapter = { kind: 'sentry', minIntervalMs: 1, defaultCadenceMs: 1, external: true, scan: async () => ({ signals: [], cursor: null, errorCount: 0 }) };`);
  fs.writeFileSync(path.join(dir, 'broken.ts'), `throw new Error('nope');`);
  fs.writeFileSync(path.join(dir, 'x.test.ts'), `throw new Error('tests are not adapters');`);
  const out = await loadAdapters(dir);
  assert.deepEqual([...out.keys()], ['sentry']);
});
