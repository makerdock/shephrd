import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { Fleet } from '../fleet.ts';
import type { HerdrAgent } from '../herdr/types.ts';
import { dropTracker } from './claude.ts';
import { closedContent, recordClosed } from '../workspace-agent/archive.ts';
import { bound, keepTranscript, keptTranscript, MAX_BYTES, MAX_FILES, MAX_MESSAGES, prune, resetKept } from './retained.ts';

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

const gone = (t: ReturnType<typeof fixture>, pane: string) => {
  t.fleet.live = undefined;
  dropTracker(t.sessionId);
  resetKept(); // a new server process
};

test('a pane that left the fleet still returns its last transcript, marked offline', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p1`;
  try {
    fs.writeFileSync(t.file, line('u1', 'user', 'plan it') + line('a1', 'assistant', 'here is the plan'));
    t.fleet.live = t.live;
    const before = await t.fleet.content(pane);
    assert.equal(before?.mode, 'transcript');
    gone(t, pane);
    const after = await t.fleet.content(pane);
    assert.deepEqual(after, { ...before, offline: true });
  } finally {
    t.restore();
  }
});

test('the conversation is persisted: it survives a restart and the harness file being deleted', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p2`;
  try {
    fs.writeFileSync(t.file, line('u1', 'user', 'hi') + line('a1', 'assistant', 'hello there'));
    t.fleet.live = t.live;
    const before = (await t.fleet.content(pane)) as { messages: unknown[] };
    assert.equal(before.messages.length, 2);
    gone(t, pane);
    fs.rmSync(t.file);
    const after = await t.fleet.content(pane);
    assert.equal(after?.mode, 'transcript');
    assert.deepEqual((after as { messages: unknown[] }).messages, before.messages);
    assert.equal((after as { offline?: boolean }).offline, true);
  } finally {
    t.restore();
  }
});

test('a gone pane with nothing recoverable says it is offline, not 404; an unknown pane stays 404', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p3`;
  try {
    (t.fleet as unknown as { screenOf: () => Promise<string> }).screenOf = async () => '';
    t.fleet.live = t.live; // the file does not exist yet: a Session that never said anything
    await t.fleet.content(pane);
    gone(t, pane);
    assert.deepEqual(await t.fleet.content(pane), { mode: 'terminal', text: '', offline: true });
    assert.equal(await t.fleet.content(`w-${randomUUID()}:p9`), null);
  } finally {
    t.restore();
  }
});

test('a closed Session opens from the kept copy once its harness file is gone', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p4`;
  try {
    fs.writeFileSync(t.file, line('u1', 'user', 'hi') + line('a1', 'assistant', 'all done'));
    t.fleet.live = t.live;
    const before = (await t.fleet.content(pane)) as { messages: unknown[] };
    const id = recordClosed({ workspaceId: 'wKept', name: 'Kept', orchestratorId: 'wKept:t1', agentKind: 'claude', agentSessionId: t.sessionId, cwd: CWD, branch: null, isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'r', closedBy: 'user' } as unknown as Parameters<typeof recordClosed>[0]);
    assert.equal(((await closedContent(id)) as { offline?: boolean }).offline, undefined, 'its own file while that exists');
    gone(t, pane);
    fs.rmSync(t.file);
    assert.deepEqual(await closedContent(id), { mode: 'transcript', sessionId: t.sessionId, messages: before.messages, offline: true });
  } finally {
    t.restore();
  }
});

test('an unreadable live pane does not wipe what was kept, another session does, and the files are private', () => {
  const pane = `w-${randomUUID()}:p5`;
  const messages = [{ id: 'm1', role: 'assistant', text: 'x', ts: 1 }] as never;
  const now = Date.now();
  keepTranscript(pane, { kind: 'claude', sessionId: 's1', cwd: '/x', messages }, now);
  resetKept();
  keepTranscript(pane, { kind: 'claude', sessionId: null, cwd: '/x', messages: [] }, now + 10_000);
  assert.equal(keptTranscript(pane, now)?.messages.length, 1);
  const dir = path.join(config.dataDir, 'transcripts');
  const file = path.join(dir, `${pane.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  keepTranscript(pane, { kind: 'claude', sessionId: 's2', cwd: '/x', messages: [] }, now + 20_000);
  assert.equal(keptTranscript(pane, now)?.sessionId, 's2');
});

test('a cloud chat comes from its box first, and is kept for when the box and its pane are gone', async () => {
  const t = fixture();
  const pane = `w-${randomUUID()}:p6`;
  const messages = [{ id: 'a', role: 'assistant' as const, text: 'from the box', ts: 1 }];
  try {
    t.fleet.live = { ...t.live, agent_session: null } as unknown as HerdrAgent;
    t.fleet.cloudLink = () => ({ state: 'reconnecting', detail: 'x', canReconnect: false, since: 1 });
    t.fleet.cloudLastScreen = () => null;
    t.fleet.cloudTranscript = async () => ({ messages, sessionId: 'box:b:s', status: 'ok', readAt: 1, failures: 0, nextReadAt: null, version: 1 });
    assert.deepEqual(await t.fleet.content(pane), { mode: 'transcript', sessionId: 'box:b:s', messages }, 'live, not offline');
    t.fleet.cloudLink = () => null;
    t.fleet.cloudTranscript = async () => null;
    gone(t, pane);
    assert.deepEqual(await t.fleet.content(pane), { mode: 'transcript', sessionId: 'box:b:s', messages, offline: true });
  } finally {
    t.restore();
  }
});

test('retention is bounded: message count, bytes per file, file count and age', () => {
  const msg = (i: number, text = 'x') => ({ id: `m${i}`, role: 'assistant', text, ts: i }) as never;
  const many = Array.from({ length: MAX_MESSAGES + 50 }, (_, i) => msg(i));
  assert.equal(bound(many).length, MAX_MESSAGES);
  assert.equal((bound(many)[0] as { id: string }).id, 'm50');
  const fat = Array.from({ length: 40 }, (_, i) => msg(i, 'y'.repeat(100_000)));
  const kept = bound(fat);
  assert.ok(kept.length < 40 && kept.length > 0);
  assert.ok(JSON.stringify(kept).length <= MAX_BYTES);
  assert.equal((kept[kept.length - 1] as { id: string }).id, 'm39', 'the newest message is kept');

  const now = Date.now();
  for (let i = 0; i < MAX_FILES + 5; i++) keepTranscript(`bound-${randomUUID()}:p`, { kind: 'claude', sessionId: 's', cwd: '/x', messages: [msg(1)] }, now);
  resetKept();
  prune(now + 120_000);
  const dir = path.join(config.dataDir, 'transcripts');
  assert.ok(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length <= MAX_FILES);
  // Too old to serve.
  keepTranscript('old:p1', { kind: 'claude', sessionId: 's', cwd: '/x', messages: [msg(1)] }, now - 31 * 86_400_000);
  assert.equal(keptTranscript('old:p1', now), null);
});
