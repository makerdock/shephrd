import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { Fleet } from '../fleet.ts';
import type { HerdrAgent } from '../herdr/client.ts';
import { dropTracker } from './claude.ts';
import { retainedPane } from './retained.ts';

// Regression: a finished Session's pane leaves herdr's snapshot, `Fleet.content` answered 404 and the app showed
// "Waiting for its first message" for a conversation that had many messages.

const CWD = '/Users/me/shephrd-retained';

const line = (uuid: string, role: 'user' | 'assistant', text: string) =>
  `${JSON.stringify({
    type: role,
    uuid,
    timestamp: new Date().toISOString(),
    entrypoint: 'cli',
    cwd: CWD,
    message: role === 'user' ? { role, content: text } : { id: `msg-${uuid}`, role, content: [{ type: 'text', text }] },
  })}\n`;

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-retained-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  const proj = path.join(dir, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(proj);
  const sessionId = randomUUID();
  const file = path.join(proj, `${sessionId}.jsonl`);
  const fleet = Object.create(Fleet.prototype) as Fleet & { live: HerdrAgent | undefined };
  (fleet as unknown as { primed: Set<unknown> }).primed = new Set();
  fleet.cloudLink = null;
  fleet.channel = () => undefined;
  fleet.herdrAgent = () => fleet.live;
  const live = { agent: 'claude', agent_session: { value: sessionId }, cwd: CWD } as unknown as HerdrAgent;
  return { fleet, sessionId, file, live, restore: () => ((config as { claudeProjectsDir: string }).claudeProjectsDir = prev) };
}

test('a pane that left the fleet still returns its last transcript', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p1`;
  try {
    fs.writeFileSync(t.file, line('u1', 'user', 'plan it') + line('a1', 'assistant', 'here is the plan'));
    t.fleet.live = t.live;
    const before = await t.fleet.content(pane);
    assert.equal(before?.mode, 'transcript');
    assert.equal(retainedPane(pane)?.sessionId, t.sessionId);

    // The Session finishes and herdr drops the pane.
    t.fleet.live = undefined;
    dropTracker(t.sessionId);
    const after = await t.fleet.content(pane);
    assert.deepEqual(after, before);
  } finally {
    t.restore();
  }
});

test('a gone pane whose transcript file is gone says it is offline, not 404', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p2`;
  try {
    fs.writeFileSync(t.file, line('u1', 'user', 'hi'));
    t.fleet.live = t.live;
    await t.fleet.content(pane);
    t.fleet.live = undefined;
    dropTracker(t.sessionId);
    fs.rmSync(t.file);
    assert.deepEqual(await t.fleet.content(pane), { mode: 'terminal', text: '', offline: true });
    // A pane Shephrd never read stays unknown.
    assert.equal(await t.fleet.content(`w-${randomUUID()}:p9`), null);
  } finally {
    t.restore();
  }
});
