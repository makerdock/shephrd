import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { CloudLink } from '@shephrd/shared';
import { Fleet } from '../fleet.ts';
import { FakeProvider } from './provider.ts';
import { BoxTranscripts, TRANSCRIPT_MARKER, chatState, parseTranscriptRead, transcriptReadScript, validTranscriptPath } from './transcript.ts';

const BOX = 'box-1';
const line = (uuid: string, role: 'user' | 'assistant', text: string) =>
  `${JSON.stringify({ type: role, uuid, timestamp: '2026-12-15T10:00:00.000Z', message: role === 'user' ? { role, content: text } : { id: `msg-${uuid}`, role, content: [{ type: 'text', text }] } })}\n`;

/** A box whose home is a real directory: the read script runs for real under bash, so the offsets are the box's own. */
function box() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'box-transcript-'));
  const dir = path.join(home, '.claude/projects/-work-repo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sess.jsonl');
  const p = new FakeProvider();
  p.boxes.set(BOX, { id: BOX, name: 'b', state: 'running', meta: { shephrd: '1' } });
  const scripts: string[] = [];
  const fail = { on: false, hang: false };
  p.handlers.push({
    match: TRANSCRIPT_MARKER,
    reply: (_b, script) => {
      scripts.push(script);
      if (fail.on) return { code: 255, stdout: '', stderr: 'ssh: connect to host failed' };
      const r = spawnSync('bash', ['-s'], { input: script, env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  });
  return { home, file, p, scripts, fail };
}

const clock = (start = 1_000_000) => {
  let t = start;
  return { now: () => t, tick: (ms: number) => void (t += ms) };
};

test('the box transcript is read over exec, incrementally, by the one TranscriptTracker', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, line('u1', 'user', 'fix it') + line('a1', 'assistant', 'on it'));
  const t = new BoxTranscripts(b.p, { now: c.now });
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual(t.get(BOX).messages.map((m) => [m.role, m.text]), [['user', 'fix it'], ['assistant', 'on it']]);
  assert.equal(t.get(BOX).status, 'ok');
  // Appended lines arrive on the next read, which starts from the offset already read.
  fs.appendFileSync(b.file, line('a2', 'assistant', 'done'));
  c.tick(2500);
  await t.read(BOX, { working: true, running: true });
  assert.equal(t.get(BOX).messages.length, 3);
  assert.match(b.scripts.at(-1)!, /^from=\d{2,}$/m);
  assert.doesNotMatch(b.scripts.at(-1)!, /^from=0$/m);
});

test('a partial last line waits for its newline, and a rewritten file starts over', async () => {
  const b = box();
  const c = clock();
  const whole = line('a1', 'assistant', 'hello');
  fs.writeFileSync(b.file, line('u1', 'user', 'hi') + whole.slice(0, 30));
  const t = new BoxTranscripts(b.p, { now: c.now });
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual(t.get(BOX).messages.map((m) => m.text), ['hi']);
  fs.appendFileSync(b.file, whole.slice(30));
  c.tick(3000);
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual(t.get(BOX).messages.map((m) => m.text), ['hi', 'hello']);
  // The box was reset: a shorter file. The old messages go, the new ones are read on the following pass.
  fs.writeFileSync(b.file, line('u9', 'user', 'new'));
  c.tick(3000);
  await t.read(BOX, { working: true, running: true });
  assert.equal(t.get(BOX).messages.length, 0);
  c.tick(3000);
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual(t.get(BOX).messages.map((m) => m.text), ['new']);
});

test('the first read of a long transcript starts near its end, on a line boundary', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, Array.from({ length: 200 }, (_, i) => line(`u${i}`, 'user', `message ${i} ${'x'.repeat(100)}`)).join(''));
  const t = new BoxTranscripts(b.p, { now: c.now, firstBytes: 4000 });
  await t.read(BOX, { working: true, running: true });
  const got = t.get(BOX).messages;
  assert.ok(got.length > 5 && got.length < 60, `read ${got.length}`);
  assert.equal(got.at(-1)!.text.startsWith('message 199'), true);
  assert.ok(got.every((m) => m.text.startsWith('message ')), 'no half line was parsed');
});

test('reads are rate capped per box: 2 s working, 15 s idle, one at a time, none for a paused box', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, line('u1', 'user', 'hi'));
  const t = new BoxTranscripts(b.p, { now: c.now });
  await Promise.all([t.read(BOX, { working: true, running: true }), t.read(BOX, { working: true, running: true })]);
  assert.equal(b.scripts.length, 1, 'concurrent callers share one read');
  c.tick(1000);
  await t.read(BOX, { working: true, running: true });
  assert.equal(b.scripts.length, 1, 'inside the working cap');
  c.tick(1100);
  await t.read(BOX, { working: true, running: true });
  assert.equal(b.scripts.length, 2);
  c.tick(5000);
  await t.read(BOX, { working: false, running: true });
  assert.equal(b.scripts.length, 2, 'inside the idle cap');
  c.tick(10_000);
  await t.read(BOX, { working: false, running: true });
  assert.equal(b.scripts.length, 3);
  c.tick(60_000);
  await t.read(BOX, { working: true, running: false });
  assert.equal(b.scripts.length, 3, 'a paused box is not asked');
  assert.equal(t.get(BOX).messages.length, 1, 'and keeps what it had');
});

test('a box not known to be running is never exec-ed, whatever the caller thinks: an exec would wake it', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, line('u1', 'user', 'hi'));
  const t = new BoxTranscripts(b.p, { now: c.now });
  const execs = () => b.p.calls.filter((x) => x.op === 'exec').length;
  // No link (the ssh lingers, or the server just started), so the caller says running; the box has idle-paused.
  b.p.boxes.get(BOX)!.state = 'paused';
  for (let i = 0; i < 4; i++) {
    await t.read(BOX, { working: i % 2 === 1, running: true });
    c.tick(15_000);
  }
  assert.equal(execs(), 0);
  assert.equal(b.p.boxes.get(BOX)!.state, 'paused', 'still asleep');
  assert.equal(t.get(BOX).status, 'paused');
  // Something else woke it (a message): read again, and an idle box is asked for before each read, not from a cached answer.
  b.p.boxes.get(BOX)!.state = 'running';
  await t.read(BOX, { working: false, running: true });
  assert.deepEqual([execs(), t.get(BOX).messages.length], [1, 1]);
  b.p.boxes.get(BOX)!.state = 'paused';
  c.tick(15_000);
  await t.read(BOX, { working: false, running: true });
  assert.deepEqual([execs(), t.get(BOX).status, t.get(BOX).messages.length], [1, 'paused', 1], 'asleep again, its messages kept');
  // The list fails: not known, so not read.
  b.p.boxes.get(BOX)!.state = 'running';
  const list = b.p.list.bind(b.p);
  b.p.list = async () => Promise.reject(new Error('offline'));
  c.tick(15_000);
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual([execs(), t.get(BOX).status], [1, 'failed']);
  // Gone from the list: deleted.
  b.p.list = list;
  b.p.boxes.delete(BOX);
  c.tick(15_000);
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual([execs(), t.get(BOX).status], [1, 'deleted']);
});

test('a new transcript file, or one rewritten in place, is another session id', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, line('u1', 'user', 'old one') + line('a1', 'assistant', 'old reply'));
  const t = new BoxTranscripts(b.p, { now: c.now });
  const read = async () => {
    c.tick(2500);
    await t.read(BOX, { working: true, running: true });
  };
  await read();
  const first = t.get(BOX).sessionId;
  assert.equal(first, `box:${BOX}:sess`);
  const next = path.join(path.dirname(b.file), 'next.jsonl');
  fs.writeFileSync(next, line('u2', 'user', 'after a clear'));
  t.notePath(BOX, next);
  await read();
  await read();
  const second = t.get(BOX);
  assert.deepEqual(second.messages.map((m) => m.text), ['after a clear']);
  assert.notEqual(second.sessionId, first);
  fs.writeFileSync(next, line('u3', 'user', 'x'));
  await read();
  await read();
  assert.deepEqual(t.get(BOX).messages.map((m) => m.text), ['x']);
  assert.notEqual(t.get(BOX).sessionId, second.sessionId);
});

test('one slow box does not hold up another cloud chat', async () => {
  const sent: string[] = [];
  let version = 1;
  const fleet = Object.assign(Object.create(Fleet.prototype), {
    cloudShown: new Map(),
    activity: new Map(),
    orchestrators: () => ['slow', 'fast'].map((id) => ({ leadPaneId: id, status: 'working', session: { cloud: { box: id } } })),
    emitEvent: (e: { paneIds: string[] }) => void sent.push(...e.paneIds),
    cloudTranscript: (pane: string) =>
      pane === 'slow' ? new Promise(() => {}) : Promise.resolve({ messages: [{ id: `m${version}`, role: 'assistant', text: 'x', ts: 1 }], sessionId: 's', status: 'ok', readAt: 1, failures: 0, nextReadAt: null, version }),
  }) as { pollCloudChats(): Promise<void> };
  void fleet.pollCloudChats();
  await new Promise((r) => setImmediate(r));
  version++;
  void fleet.pollCloudChats();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['fast']);
});

test('a failed or slow read keeps the messages, backs off, and recovers by itself', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, line('u1', 'user', 'hi'));
  const t = new BoxTranscripts(b.p, { now: c.now, backoffMs: 2000 });
  await t.read(BOX, { working: true, running: true });
  b.fail.on = true;
  c.tick(2500);
  await t.read(BOX, { working: true, running: true });
  let s = t.get(BOX);
  assert.deepEqual([s.status, s.failures, s.messages.length], ['failed', 1, 1]);
  assert.equal(s.nextReadAt, c.now() + 2000);
  // Inside the backoff nothing is sent; the second failure doubles the wait.
  c.tick(1000);
  await t.read(BOX, { working: true, running: true });
  assert.equal(t.get(BOX).failures, 1);
  c.tick(1500);
  await t.read(BOX, { working: true, running: true });
  s = t.get(BOX);
  assert.deepEqual([s.failures, s.nextReadAt], [2, c.now() + 4000]);
  // The box is back (network returned): the next read after the wait succeeds, appended lines included.
  b.fail.on = false;
  fs.appendFileSync(b.file, line('a1', 'assistant', 'still here'));
  c.tick(4100);
  await t.read(BOX, { working: true, running: true });
  s = t.get(BOX);
  assert.deepEqual([s.status, s.failures, s.nextReadAt, s.messages.length], ['ok', 0, null, 2]);
});

test('secrets in the transcript are redacted before anything keeps them', async () => {
  const b = box();
  const c = clock();
  fs.writeFileSync(b.file, line('a1', 'assistant', 'token is ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok') + line('u1', 'user', 'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAA'));
  const t = new BoxTranscripts(b.p, { now: c.now });
  await t.read(BOX, { working: true, running: true });
  const all = JSON.stringify(t.get(BOX).messages);
  assert.doesNotMatch(all, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/);
  assert.doesNotMatch(all, /AAAAAAAAAAAAAAAAAAAAAAAA/);
  assert.match(all, /redacted/);
});

test('no transcript on the box yet, and a hinted path from a hook', async () => {
  const b = box();
  const c = clock();
  const t = new BoxTranscripts(b.p, { now: c.now });
  fs.rmSync(path.join(b.home, '.claude'), { recursive: true });
  await t.read(BOX, { working: true, running: true });
  assert.equal(t.get(BOX).status, 'none');
  // The hook's box-side path is read; a path that could escape the quotes is ignored.
  const other = path.join(b.home, 'elsewhere.jsonl');
  fs.writeFileSync(other, line('u1', 'user', 'from the hinted file'));
  t.notePath(BOX, "/x/y'; rm -rf ~; '.jsonl");
  t.notePath(BOX, other);
  await t.read(BOX, { working: true, running: true });
  assert.deepEqual(t.get(BOX).messages.map((m) => m.text), ['from the hinted file']);
  assert.ok(b.scripts.at(-1)!.includes(`f='${other}'`));
  assert.equal(validTranscriptPath('/home/u/.claude/projects/-a/b.jsonl'), true);
  assert.equal(validTranscriptPath('/home/u/../etc/x.jsonl'), false);
  assert.equal(validTranscriptPath('/home/u/x.txt'), false);
  assert.deepEqual(parseTranscriptRead(`${TRANSCRIPT_MARKER} none\n`), { none: true });
  assert.equal(parseTranscriptRead('garbage'), null);
  assert.match(transcriptReadScript(null, 0, 10, 10), /ls -t "\$HOME"\/\.claude\/projects/);
});

test('each empty state of a cloud Session chat has its own reason', () => {
  const chat = (over: Partial<Parameters<typeof chatState>[0]['chat']> = {}) => ({ messages: [], sessionId: 's', status: 'empty' as const, readAt: 5, failures: 0, nextReadAt: null, version: 0, ...over });
  const msg = [{ id: 'a', role: 'assistant' as const, text: 'x', ts: 1 }];
  const reason = (chatArg: ReturnType<typeof chat>, linkState: Parameters<typeof chatState>[0]['linkState'] = null, screenAt: number | null = null) => chatState({ chat: chatArg, linkState, screenAt }).reason;
  assert.equal(reason(chat(), 'reconnecting'), 'mirror-down');
  assert.equal(reason(chat(), 'detached'), 'mirror-down');
  assert.equal(reason(chat({ status: 'none', readAt: null })), 'no-transcript');
  assert.equal(reason(chat({ status: 'unread', readAt: null })), 'no-transcript');
  assert.equal(reason(chat(), 'paused'), 'box-paused');
  assert.equal(reason(chat(), 'deleted'), 'box-deleted');
  // The provider's list can know before the mirror's link does.
  assert.equal(reason(chat({ status: 'paused' })), 'box-paused');
  assert.equal(reason(chat({ status: 'deleted' }), 'reconnecting'), 'box-deleted');
  assert.equal(reason(chat()), 'idle-empty');
  assert.equal(reason(chat({ status: 'failed', failures: 3, nextReadAt: 9 })), 'reading-failed');
  // Messages showing normally: no reason. With the mirror down they keep showing, with the reason alongside.
  assert.equal(reason(chat({ messages: msg, status: 'ok' })), undefined);
  assert.equal(reason(chat({ messages: msg, status: 'ok' }), 'reconnecting'), 'mirror-down');
  assert.deepEqual(chatState({ chat: chat({ messages: msg, status: 'ok' }), linkState: null, screenAt: 7 }), { source: 'transcript', screenAt: 7 });
  assert.equal(chatState({ chat: chat(), linkState: 'detached', screenAt: 7 }).source, 'screen');
  assert.equal(chatState({ chat: chat(), linkState: 'detached', screenAt: null }).source, 'none');
  assert.deepEqual(chatState({ chat: chat({ status: 'failed', failures: 2, nextReadAt: 99 }), linkState: null, screenAt: null }), { source: 'none', reason: 'reading-failed', readAt: 5, failures: 2, nextReadAt: 99 });
});

test('Fleet.content serves the box transcript while the mirror is down, and falls back to the screen when it has none', async () => {
  const fleet = Object.create(Fleet.prototype) as Fleet;
  fleet.herdrAgent = () => undefined;
  const link: CloudLink = { state: 'detached', detail: 'x', canReconnect: true, since: 5 };
  let linked: CloudLink | null = link;
  fleet.cloudLink = () => linked;
  fleet.cloudLastScreen = () => ({ text: 'old screen', at: 1 });
  const msgs = [{ id: 'a', role: 'assistant' as const, text: 'hello from the box', ts: 1 }];
  let chat: Awaited<ReturnType<NonNullable<Fleet['cloudTranscript']>>> = { messages: msgs, sessionId: 'box:b', status: 'ok', readAt: 1, failures: 0, nextReadAt: null, version: 1 };
  fleet.cloudTranscript = async () => chat;
  assert.deepEqual(await fleet.content('w1:p1'), { mode: 'transcript', sessionId: 'box:b', messages: msgs });
  // A failed read still serves the messages it had.
  chat = { ...chat, status: 'failed', failures: 2 };
  assert.equal((await fleet.content('w1:p1'))?.mode, 'transcript');
  // Nothing read: what the mirror showed is the fallback, never less than before.
  chat = { ...chat, messages: [], status: 'none' };
  assert.deepEqual(await fleet.content('w1:p1'), { mode: 'terminal', text: 'old screen' });
  linked = null;
  fleet.cloudTranscript = async () => null;
  linked = link;
  assert.deepEqual(await fleet.content('w1:p1'), { mode: 'terminal', text: 'old screen' });
});
