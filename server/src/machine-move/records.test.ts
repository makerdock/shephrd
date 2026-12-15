import './test-data-dir.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { MigrationManifest, RequestRecord } from '@shephrd/shared';
import { deleteMemory, listMemories } from '../memory/browse.ts';
import { recall, remember } from '../memory/memory.ts';
import { db } from '../store/db.ts';
import { archiveItem, itemTimes } from '../store/list-items.ts';
import { getPlan, readPlan, savePlan } from '../store/plans.ts';
import { getRequest, newRequest, saveRequest } from '../workspace-agent/ledger.ts';
import { derivedId } from './ids.ts';
import { manifestHash, readManifest } from './manifest.ts';
import { exportRecords, importRecords, type Places } from './records.ts';

// The stores the import needs that pull in the whole server: their tables, as they create them.
db.exec(`CREATE TABLE IF NOT EXISTS closed_sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, closed_at INTEGER NOT NULL, reopened_at INTEGER, json TEXT NOT NULL, reopened_as TEXT)`);
db.exec(`CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, next_at INTEGER, json TEXT NOT NULL)`);
db.exec(`CREATE TABLE IF NOT EXISTS attention_dismissed (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at INTEGER NOT NULL)`);

const here: Places = { root: '/Users/ann/code/app', worktrees: '/Users/ann/.shephrd/worktrees/app', home: '/Users/ann' };
const there: Places = { root: '/home/box/work/app', worktrees: '/home/box/.shephrd/worktrees/app', home: '/home/box' };
const OLD_TS = 1_600_000_000_000;

function fixture(ws: string) {
  const tab = `${ws}:tA`;
  const reqs: RequestRecord[] = [];
  for (let i = 0; i < 70; i++) reqs.push(newRequest(ws, `Request number ${i} in ${ws}`, null));
  const r = reqs[0]!;
  r.status = 'review';
  r.sessions = [{ orchestratorId: tab, paneId: `${ws}:pB`, label: 'A' }];
  r.chat = { kind: 'decision', question: 'Which?', refs: [{ kind: 'session', label: 'A', url: null, id: tab }], anchor: { paneId: `agent:${ws}`, messageId: null } as never, chosen: 'yes' };
  saveRequest(r);
  savePlan(readPlan({ title: `See outcome:${r.id}`, waves: [{ todos: [{ title: 'x', paneId: `${ws}:pB` }] }] }, { orchestratorId: tab, workspaceId: ws }, null));
  archiveItem(tab, ws, OLD_TS);
  remember({ kind: 'fact', ref: r.id, workspaceId: ws, text: `Builds from /Users/ann/code/app for ${ws}`, ts: OLD_TS, importance: 0.9 });
  for (let i = 0; i < 40; i++) {
    const id = `cs_${randomBytes(4).toString('hex')}`;
    db.prepare(`INSERT INTO closed_sessions (id, workspace_id, closed_at, json) VALUES (?, ?, ?, ?)`).run(id, ws, OLD_TS + i, JSON.stringify({ id, workspaceId: ws, orchestratorId: `${ws}:tC${i}`, name: `S${i}`, agentSessionId: 'resume-me', cwd: '/Users/ann/.shephrd/worktrees/app/feat-x', kept: [] }));
  }
  db.prepare(`INSERT INTO reminders VALUES (?, ?, 'active', 5, ?)`).run(`rm-${ws}`, ws, JSON.stringify({ id: `rm-${ws}`, workspaceId: ws, enabled: true, nextAt: 5, builtin: null }));
  db.prepare(`INSERT INTO attention_dismissed VALUES (?, 'f', 1)`).run(`outcome:${r.id}`);
  db.prepare(`INSERT INTO attention_dismissed VALUES (?, 'f', 1)`).run(`outcome:req_of_someone_else_${ws}`);
  return { tab, r };
}

function manifest(ws: string, over: Partial<MigrationManifest> = {}): MigrationManifest {
  const out = exportRecords(ws, here, [{ orchestratorId: `${ws}:tLive`, name: 'Live', agentKind: 'claude', cwd: here.root!, branch: 'main', isWorktree: false, requestId: null, kind: null }]);
  return { format: 'shephrd-migration', version: 1, exportId: randomBytes(16).toString('hex'), createdAt: 1, source: { serverId: 's', name: 'Old Mac' }, repo: { key: 'github.com/a/app', owner: 'a', repo: 'app' }, workspace: { id: ws, name: 'app', archived: false }, playbookOverride: '## Rules\n- one', blobs: [], git: { branches: [{ name: 'main', head: 'a'.repeat(40), pushed: true }], worktrees: [{ path: '{{shephrd:root}}', branch: 'main', head: 'a'.repeat(40), snapshot: null, tree: null }], stashes: [], bundleSha256: null }, handoffs: [], ...out, ...over };
}

const count = (t: string, ws: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${t} WHERE workspace_id = ?`).get(ws) as { n: number }).n);

test('every record moves, past the lists caps, remapped and without resume ids or machine paths', () => {
  const { tab, r } = fixture('wsrc1');
  const m = readManifest(JSON.parse(JSON.stringify(manifest('wsrc1'))));
  assert.ok(!JSON.stringify(m).includes('resume-me'));
  assert.ok(!JSON.stringify(m).includes('/Users/ann'));
  const out = importRecords(m, manifestHash(m), { workspaceId: 'wdst1', places: there, addPlaybook: () => true });
  assert.equal(count('requests', 'wdst1'), 70);
  assert.equal(count('closed_sessions', 'wdst1'), 41); // 40 closed and the live one
  assert.equal(count('requests', 'wsrc1'), 70); // the source is untouched
  assert.equal(out.playbookKept, false);

  const rid = derivedId(m.exportId, r.id, 'wdst1');
  const newTab = derivedId(m.exportId, tab, 'wdst1');
  const got = getRequest(rid)!;
  assert.equal(got.workspaceId, 'wdst1');
  assert.equal(got.sessions[0]!.orchestratorId, newTab);
  assert.equal(got.chat!.anchor.paneId, 'agent:wdst1');
  assert.equal(got.chat!.refs[0]!.id, newTab);
  assert.equal(got.chat!.chosen, 'yes'); // answered stays answered
  assert.equal(getPlan(newTab)!.title, `See outcome:${rid}`);
  assert.equal(itemTimes(newTab).archivedAt, OLD_TS);
  const closed = db.prepare(`SELECT json FROM closed_sessions WHERE workspace_id = 'wdst1' ORDER BY closed_at LIMIT 1`).get() as { json: string };
  assert.equal(JSON.parse(closed.json).agentSessionId, null);
  assert.equal(JSON.parse(closed.json).cwd, '/home/box/.shephrd/worktrees/app/feat-x');
  assert.ok(db.prepare(`SELECT 1 FROM attention_dismissed WHERE id = ?`).get(`outcome:${rid}`));
  const reminder = db.prepare(`SELECT next_at, json FROM reminders WHERE workspace_id = 'wdst1'`).get() as { next_at: number | null; json: string };
  assert.equal(reminder.next_at, null);
  assert.equal(JSON.parse(reminder.json).enabled, false);
  const fact = recall('builds', 'wdst1').find((h) => h.kind === 'fact')!;
  assert.equal(fact.ts, OLD_TS);
  assert.equal(fact.importance, 0.9);
  assert.equal(fact.ref, rid);
  assert.match(fact.text, /\/home\/box\/work\/app/);
});

test('another Workspace dismissals stay behind', () => {
  fixture('wsrc2');
  const m = manifest('wsrc2');
  const ids = m.records.find((x) => x.table === 'attention_dismissed')!.rows.map((x) => x.id);
  assert.equal(ids.length, 1);
});

test('importing twice writes nothing the second time; other contents under the same id are refused', () => {
  fixture('wsrc3');
  const m = manifest('wsrc3');
  const target = { workspaceId: 'wdst3', places: there, addPlaybook: () => true };
  importRecords(m, manifestHash(m), target);
  assert.equal(importRecords(m, manifestHash(m), target).replayed, true);
  assert.equal(count('requests', 'wdst3'), 70);
  assert.throws(() => importRecords(m, 'other', target), /different contents/);
  // Opened again under another Workspace id: the stored result stands.
  assert.equal(importRecords(m, manifestHash(m), { ...target, workspaceId: 'wdst3b' }).workspaceId, 'wdst3');
  assert.throws(() => importRecords({ ...m, exportId: 'e'.repeat(32) }, 'h', target), /already moved here/);
});

test('secrets are redacted again on import, whatever the manifest says', () => {
  fixture('wsrc6');
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const m = manifest('wsrc6', { playbookOverride: `Use ${token}` });
  m.records.find((r) => r.table === 'requests')!.rows[0]!.json = JSON.stringify({ id: 'req_x', text: `with ${token}`, sessions: [] });
  let playbook = '';
  importRecords(m, manifestHash(m), { workspaceId: 'wdst6', places: there, addPlaybook: (t) => { playbook = t; return true; } });
  assert.ok(!playbook.includes(token) && playbook.includes('[redacted]'));
  for (const r of db.prepare(`SELECT json FROM requests WHERE workspace_id = 'wdst6'`).all() as { json: string }[]) assert.ok(!r.json.includes(token));
});

test('a failure part way leaves no half import', () => {
  fixture('wsrc4');
  const m = manifest('wsrc4');
  const target = { workspaceId: 'wdst4', places: there, addPlaybook: () => { throw new Error('disk full'); } };
  assert.throws(() => importRecords(m, manifestHash(m), target), /disk full/);
  for (const t of ['requests', 'plans', 'closed_sessions', 'memory_meta', 'migration_imports']) assert.equal(count(t, 'wdst4'), 0, t);
});

test('memory already on the destination is kept, not doubled', () => {
  fixture('wsrc5');
  remember({ kind: 'fact', ref: 'x', workspaceId: 'wdst5', text: 'Builds from /home/box/work/app for wdst5', ts: 42 });
  const m = manifest('wsrc5');
  assert.equal(importRecords(m, manifestHash(m), { workspaceId: 'wdst5', places: there, addPlaybook: () => false }).memoriesKept, 1);
});

test('a memory deleted here does not arrive with the move, nor what was folded into it; every row is accounted for', () => {
  fixture('wsrc7');
  // "npm" is folded into "pnpm" on the source; the destination's user deleted "pnpm".
  remember({ kind: 'preference', ref: 'a', workspaceId: 'wsrc7', text: 'Always use npm for installs in the quokka repo.', ts: OLD_TS });
  remember({ kind: 'preference', ref: 'b', workspaceId: 'wsrc7', text: 'Always use pnpm for installs in the quokka repo.' });
  deleteMemory(remember({ kind: 'preference', ref: 'c', workspaceId: 'wdst7', text: 'always use pnpm for installs in the quokka repo' })!);
  const m = manifest('wsrc7');
  const out = importRecords(m, manifestHash(m), { workspaceId: 'wdst7', places: there, addPlaybook: () => true });
  assert.equal(listMemories({ workspaceId: 'wdst7', q: 'quokka', stale: true }).total, 0);
  assert.equal(Number((db.prepare(`SELECT count(*) AS n FROM memory WHERE workspace_id = 'wdst7' AND text LIKE '%quokka%'`).get() as { n: number }).n), 0);
  assert.equal(out.memoriesKept, 2);
  assert.equal(out.inserted.memory! + out.memoriesKept, m.records.find((r) => r.table === 'memory')!.rows.length, 'verify.ts compares these');
  assert.equal(count('memory_meta', 'wdst7'), out.inserted.memory);
});

test('a manifest this server cannot read is refused before anything is written', () => {
  const ok = manifest('wsrc1');
  const refuse = (over: object, why: RegExp) => assert.throws(() => readManifest({ ...ok, ...over }), why);
  refuse({ version: 2 }, /version 2.*update Shephrd/);
  refuse({ format: 'zip' }, /not a Shephrd migration/);
  refuse({ repo: { key: 'github.com.evil.com/a/b', owner: 'a', repo: 'b' } }, /repository/);
  refuse({ records: [{ table: 'sqlite_master', rows: [] }] }, /unknown/);
  refuse({ records: [{ table: 'requests', rows: [{ 'id) --': 1 }] }] }, /unknown column/);
  refuse({ records: [{ table: 'plans', rows: [{ orchestrator_id: 'a', json: '[]' }] }] }, /not an object/);
  for (const p of ['../x', '/etc/passwd', 'a/../b', 'a//b', 'a\\b', '', 'a/.git/hooks/x', 'a/\0']) {
    refuse({ blobs: [{ sha256: 'a'.repeat(64), bytes: 1, kind: 'upload', path: p }] }, /file entry/);
  }
  refuse({ extra: 1 }, /unknown or missing parts/);
  refuse({ git: undefined }, /git state/);
  refuse({ git: { ...ok.git, branches: [{ name: '--upload-pack=x', head: 'a'.repeat(40), pushed: true }] } }, /branch/);
  refuse({ git: { ...ok.git, worktrees: [...ok.git.worktrees, { ...ok.git.worktrees[0]!, path: '{{shephrd:home}}/../x' }] } }, /bad path/);
  refuse({ git: { ...ok.git, bundleSha256: 'b'.repeat(64) } }, /bundle/);
  refuse({ handoffs: [{ closedSessionId: 'cs_unknown', text: 'x' }] }, /handoff/);
  const blob = (p: string) => ({ sha256: 'a'.repeat(64), bytes: 1, kind: 'upload', path: p });
  refuse({ blobs: [blob('a/B.png'), blob('a/b.png')] }, /share a path/);
});
