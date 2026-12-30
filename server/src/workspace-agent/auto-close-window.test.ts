import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The delivered-Session window through the real `Attention.autoCloseNow` tick (the guard test in auto-close-guard.test.ts
// reads the same `closed_sessions` table): a delivered ops Session is not closed inside the window and is after it.
process.env.SHEPHRD_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-closewindow-'));
delete process.env.SHEPHRD_DELIVERED_GRACE_MS;
const { Attention } = await import('./attention.ts');
const { applyDelivery, readDelivery } = await import('./outcomes.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');
const { db } = await import('../store/db.ts');

const MIN = 60_000;
const closedRows = (id: string) => (db.prepare(`SELECT COUNT(*) AS n FROM closed_sessions WHERE json_extract(json, '$.orchestratorId') = ?`).get(id) as { n: number }).n;

function setup(tag: string, deliveredAgoMs: number, decide?: 'done') {
  const id = `wCW:t${tag}`;
  const req = newRequest('wCW', `ops ${tag}`, null);
  req.sessions.push({ orchestratorId: id, paneId: `${id}-p`, label: tag });
  applyDelivery(req, { ...readDelivery({ summary: 'Verified', details: 'all green', outcome: 'ops' }, 'ops', id), deliveredAt: Date.now() - deliveredAgoMs });
  if (decide) req.decision = { kind: decide, note: null, at: Date.now(), by: 'user' };
  saveRequest(req);
  const o = { id, workspaceId: 'wCW', name: tag, level: 'project', leadPaneId: `${id}-p`, spawned: [], needsYou: false, status: 'idle', session: { requestId: req.id, outcome: 'ops', branch: null }, agents: [{ paneId: `${id}-p`, cwd: '/nonexistent', kind: 'claude', status: 'idle', sessionId: `sess-${tag}`, lastActivityAt: 0 }] };
  const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [{ id: 'wCW', root: null }] }, snapshot: { panes: [] }, transcriptSessionOf: () => null, orchestrators: () => [], lastMessage: async () => null, refreshNow: () => {} });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const a = new Attention(fleet as never, agents as never, {} as never, () => {}) as unknown as Record<string, unknown> & { autoCloseNow(o: unknown): Promise<void> };
  a.prsOf = async () => [];
  a.ownedPrUrls = async () => new Set();
  return { id, o, tick: () => a.autoCloseNow(o) };
}

describe('auto-close of a delivered ops Session honours the window', () => {
  it('inside the window it stays open; after it, it closes', async () => {
    const inside = setup('inside', 2 * MIN);
    await inside.tick();
    assert.equal(closedRows(inside.id), 0, 'delivered 2 min ago: still open for follow-up questions');
    const after = setup('after', 11 * MIN);
    await after.tick();
    assert.equal(closedRows(after.id), 1, 'delivered 11 min ago: closed');
  });

  it('the user marking it Done closes it inside the window', async () => {
    const done = setup('done', MIN, 'done');
    await done.tick();
    assert.equal(closedRows(done.id), 1);
  });
});

after(() => {
  // Attention's timers would keep the process open; the suite is over.
  setTimeout(() => process.exit(), 200).unref?.();
  setTimeout(() => process.exit(), 3000);
});
