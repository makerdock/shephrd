import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { allTrackers, getTracker, pruneTrackers, TRACKER_IDLE_MS } from './claude.ts';

// Regression for docs/plans/speed.md H1: the fleet's transcript poll dropped every tracker without a herdr pane each
// 1.5 s, which is every headless Workspace agent's. The Workspace agent's poll then made a new tracker, re-read the
// whole JSONL (≈27 MB a tick across the fleet) and sent every message again (≈400 KB/s of SSE to every viewer).

const CWD = '/Users/me/shephrd';

function transcript(): { sessionId: string; file: string; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-trackers-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  const proj = path.join(dir, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(proj);
  const sessionId = randomUUID();
  const file = path.join(proj, `${sessionId}.jsonl`);
  return { sessionId, file, restore: () => ((config as { claudeProjectsDir: string }).claudeProjectsDir = prev) };
}

const line = (uuid: string, role: 'user' | 'assistant', text: string) =>
  `${JSON.stringify({
    type: role,
    uuid,
    timestamp: new Date().toISOString(),
    entrypoint: 'sdk-ts',
    cwd: CWD,
    message: role === 'user' ? { role, content: text } : { id: `msg-${uuid}`, role, content: [{ type: 'text', text }] },
  })}\n`;

test('a tracker no pane holds survives the fleet poll, so an unchanged transcript reads as no news', async () => {
  const t = transcript();
  try {
    fs.writeFileSync(t.file, line('u1', 'user', 'hi') + line('a1', 'assistant', 'hello'));
    // The Workspace agent's poll: first read is the history.
    const first = getTracker(t.sessionId, CWD)!;
    assert.equal((await first.refresh()).length, 2);
    // The fleet's poll runs with no pane for this session (headless Workspace agents never have one).
    pruneTrackers(new Set());
    // Next Workspace-agent tick: the same tracker, and nothing to send.
    const again = getTracker(t.sessionId, CWD)!;
    assert.equal(again, first, 'the tracker was dropped and rebuilt from offset 0');
    assert.deepEqual(await again.refresh(), []);
    assert.deepEqual(await again.refresh(), []);
    // A new line is the only thing reported.
    fs.appendFileSync(t.file, line('a2', 'assistant', 'more'));
    pruneTrackers(new Set());
    const changed = await getTracker(t.sessionId, CWD)!.refresh();
    assert.deepEqual(changed.map((m) => m.text), ['more']);
  } finally {
    t.restore();
  }
});

test('a tracker nobody has asked for in a while is dropped, unless a pane holds it', () => {
  // Each made in its own projects dir, so each is looked up while its dir is the configured one.
  const held = transcript();
  fs.writeFileSync(held.file, line('u1', 'user', 'hi'));
  assert.ok(getTracker(held.sessionId, CWD));
  const idle = transcript();
  fs.writeFileSync(idle.file, line('u1', 'user', 'hi'));
  assert.ok(getTracker(idle.sessionId, CWD));
  try {
    const later = Date.now() + TRACKER_IDLE_MS + 1;
    pruneTrackers(new Set([held.sessionId]), later);
    const ids = new Set([...allTrackers()].map((x) => x.sessionId));
    assert.ok(ids.has(held.sessionId), 'a pane-held tracker is kept');
    assert.ok(!ids.has(idle.sessionId), 'an idle tracker is dropped');
  } finally {
    idle.restore();
    held.restore();
  }
});
