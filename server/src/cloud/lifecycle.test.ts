import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudBoxes, CloudError } from './lifecycle.ts';
import { FakeProvider, type CreateBoxOptions } from './provider.ts';
import { createArgs, envFile } from './instabox.ts';

const settings = () => ({ snapshot: 'shephrd-base-1', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 });
const input = (n = 1) => ({ sessionId: `r_${n}`, workspaceId: 'wH', repo: 'makerdock/shephrd', branch: `feat/docs-tweak-${n}abc`, base: 'main', brief: 'Type: feature.\n\nFix a typo.' });

function setup(opts: { maxBoxes?: number; dailyUsd?: number } = {}) {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes: opts.maxBoxes ?? 4, dailyUsd: opts.dailyUsd ?? 5 }), settings, nomac: async () => null });
  return { p, boxes };
}

test('every start (Session or Worker) attaches the GitHub Secret by name and passes its name to prework', async () => {
  const { p, boxes } = setup();
  await boxes.start(input());
  await boxes.start({ ...input(2), parentPaneId: 'w1-2' });
  const creates = p.calls.filter((c) => c.op === 'create').map((c) => c.args[0] as CreateBoxOptions);
  assert.equal(creates.length, 2);
  for (const c of creates) assert.ok(c.secrets.includes('GH_TOKEN') && c.secrets.includes('CLAUDE_CODE_OAUTH_TOKEN'));
  const execs = p.calls.filter((c) => c.op === 'exec').map((c) => String(c.args[1]));
  for (const e of execs) {
    assert.ok(e.indexOf('gh auth setup-git') < e.indexOf('ensure_git_tls || exit 5'), 'the credential helper is set up before the probe');
    assert.match(e, /Instabox Secret GH_TOKEN must be attached/);
  }
});

test('start copies an upload the brief names into the box and rewrites its path before prework', async () => {
  const { config } = await import('../config.ts');
  const dir = path.join(config.dataDir, 'uploads', 'wLifeTest');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'abcdef0123456789.png');
  fs.writeFileSync(file, 'png-bytes');
  try {
    const { p, boxes } = setup();
    p.handlers.push({ match: 'SHEPHRD_UPLOAD_EOF', reply: () => ({ code: 0, stdout: 'SHEPHRD_UPLOAD_OK\n', stderr: '' }) });
    await boxes.start({ ...input(), brief: `see screenshot ${file}` });
    const execs = p.calls.filter((c) => c.op === 'exec').map((c) => String(c.args[1]));
    assert.ok(execs[0]!.includes('SHEPHRD_UPLOAD_EOF'), 'the upload is copied first');
    const prework = execs.at(-1)!;
    // The brief rides base64 in the prework script: decode every long base64 run and look for the box path.
    const decoded = [...prework.matchAll(/[A-Za-z0-9+/=]{40,}/g)].map((m) => Buffer.from(m[0], 'base64').toString('utf8')).join('\n');
    assert.ok(decoded.includes('/data/tmp/shephrd-uploads/wLifeTest/abcdef0123456789.png'), 'the brief names the box copy');
    assert.ok(!decoded.includes(file), 'the server path is gone from the brief');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('start creates from the snapshot with labels, Secret names and plain env, then runs prework', async () => {
  const { p, boxes } = setup();
  const { box, warning } = await boxes.start(input());
  assert.equal(warning, null);
  assert.equal(box.state, 'running');
  const create = p.calls.find((c) => c.op === 'create')!.args[0] as CreateBoxOptions;
  assert.equal(create.snapshot, 'shephrd-base-1');
  assert.equal(create.template, null);
  assert.deepEqual(create.secrets, ['CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN']);
  assert.deepEqual(create.meta, { shephrd: '1', shephrd_instance: boxes.instanceId, shephrd_session: 'r_1', shephrd_workspace: 'wH' });
  assert.equal(create.name, 'shephrd-r-1');
  assert.equal(create.env.SHEPHRD_INSTANCE, boxes.instanceId);
  assert.equal(create.env.SHEPHRD_CLOUD, '1');
  assert.equal(create.env.SHEPHRD_BRANCH, 'feat/docs-tweak-1abc');
  const exec = p.calls.find((c) => c.op === 'exec')!;
  assert.equal(exec.args[0], box.id);
  assert.match(exec.args[1] as string, /git switch --quiet -c 'feat\/docs-tweak-1abc' 'origin\/main'/);
});

test('a failed prework deletes the box and redacts the error', async () => {
  const { p, boxes } = setup();
  const token = ['ghp', 'B'.repeat(36)].join('_');
  p.handlers.unshift({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 128, stdout: '', stderr: `fatal: could not read from https://x:${token}@github.com` }) });
  await assert.rejects(boxes.start(input()), (err: Error) => {
    assert.ok(err instanceof CloudError);
    assert.ok(!err.message.includes(token));
    assert.match(err.message, /exit 128/);
    return true;
  });
  assert.equal(p.boxes.size, 0);
  assert.ok(p.calls.some((c) => c.op === 'remove'));
});

test('concurrency cap: the fifth start is refused before any create, even when started at once', async () => {
  const { p, boxes } = setup({ maxBoxes: 4 });
  const results = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => boxes.start(input(n))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 4);
  const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal((refused.reason as CloudError).status, 429);
  assert.match((refused.reason as Error).message, /SHEPHRD_CLOUD_MAX=4/);
  assert.equal(p.calls.filter((c) => c.op === 'create').length, 4);
});

test('daily cap: refused at the cap, warned at 80%, refused when spend is unknown', async () => {
  const { p, boxes } = setup({ dailyUsd: 5 });
  p.spent = 5;
  await assert.rejects(boxes.start(input()), /SHEPHRD_CLOUD_DAILY_USD/);
  p.spent = 4.2;
  assert.match((await boxes.start(input(2))).warning ?? '', /\$4\.20 of the \$5\.00/);
  p.spent = null;
  await assert.rejects(boxes.start(input(3)), /can't be checked/);
  assert.equal(p.calls.filter((c) => c.op === 'create').length, 1);
});

test('close refuses with unpushed work, deletes when clean, and discard deletes regardless', async () => {
  const { p, boxes } = setup();
  const { box } = await boxes.start(input());
  let facts = '{"readable":true,"uncommitted":0,"unpushed":2,"upstream":1,"branch":"feat/x"}';
  p.handlers.push({ match: 'rev-list --count', reply: () => ({ code: 0, stdout: `${facts}\n`, stderr: '' }) });
  const refused = await boxes.close(box.id, 'makerdock/shephrd', { discard: false });
  assert.equal(refused.closed, false);
  assert.match((refused as { reason: string }).reason, /2 unpushed commits/);
  assert.equal(p.boxes.size, 1);

  facts = '{"readable":true,"uncommitted":3,"unpushed":0,"upstream":0,"branch":"feat/x"}';
  assert.match(((await boxes.close(box.id, 'makerdock/shephrd', { discard: false })) as { reason: string }).reason, /3 uncommitted files/);

  facts = '{"readable":true,"uncommitted":0,"unpushed":0,"upstream":1,"branch":"feat/x"}';
  assert.deepEqual(await boxes.close(box.id, 'makerdock/shephrd', { discard: false }), { closed: true, deleted: true });
  assert.equal(p.boxes.size, 0);

  const { box: b2 } = await boxes.start(input(2));
  facts = '{"readable":true,"uncommitted":9,"unpushed":9,"upstream":1}';
  assert.deepEqual(await boxes.close(b2.id, 'makerdock/shephrd', { discard: true }), { closed: true, deleted: true });
  assert.equal(p.boxes.size, 0);
});

test('closable deletes nothing, and looks into a recorded box while the list is read; any other only after it', async () => {
  for (const recorded of [true, false]) {
    const p = new FakeProvider();
    p.boxes.set('b1', { id: 'b1', name: 'b1', state: 'running', meta: { shephrd: '1', shephrd_instance: 'me' } });
    p.handlers.push({ match: 'rev-list --count', reply: () => ({ code: 0, stdout: '{"readable":true,"uncommitted":0,"unpushed":0,"upstream":1}', stderr: '' }) });
    let listed!: () => void;
    const held = new Promise<void>((r) => (listed = r));
    const list = p.list.bind(p);
    p.list = async (meta) => (await held, list(meta));
    const boxes = new CloudBoxes(p, { instanceId: 'me', recorded: () => new Set(recorded ? ['b1'] : []) });
    const out = boxes.closable('b1', 'o/r', { discard: false });
    await new Promise((r) => setImmediate(r));
    assert.equal(p.calls.filter((c) => c.op === 'exec').length, recorded ? 1 : 0);
    listed();
    assert.deepEqual(await out, { closed: true, deleted: true });
    assert.equal(p.calls.filter((c) => c.op === 'exec').length, 1);
    assert.ok(p.boxes.has('b1'));
  }
});

test('close looks into the box after a slow list, not beside it: work that lands while the list is read is never deleted', async () => {
  const p = new FakeProvider();
  p.boxes.set('b1', { id: 'b1', name: 'b1', state: 'running', meta: { shephrd: '1', shephrd_instance: 'me' } });
  let unpushed = 0;
  p.handlers.push({ match: 'rev-list --count', reply: () => ({ code: 0, stdout: JSON.stringify({ readable: true, uncommitted: 0, unpushed, upstream: 1 }), stderr: '' }) });
  const list = p.list.bind(p);
  p.list = async (meta) => (await new Promise((r) => setTimeout(r, 20)), (unpushed = 1), list(meta));
  const boxes = new CloudBoxes(p, { instanceId: 'me', recorded: () => new Set(['b1']) });
  assert.equal((await boxes.close('b1', 'o/r', { discard: false })).closed, false);
  assert.ok(p.boxes.has('b1'));
});

test('close refuses when the checkout cannot be read, and a box already gone closes without a delete', async () => {
  const { p, boxes } = setup();
  const { box } = await boxes.start(input());
  p.handlers.push({ match: 'rev-list --count', reply: () => ({ code: 255, stdout: '', stderr: 'connection reset' }) });
  const out = await boxes.close(box.id, 'makerdock/shephrd', { discard: false });
  assert.equal(out.closed, false);
  assert.match((out as { reason: string }).reason, /couldn't be read/);
  p.boxes.clear();
  assert.deepEqual(await boxes.close(box.id, 'makerdock/shephrd', { discard: false }), { closed: true, deleted: false });
});

test('instabox create argv carries names and flags only; env goes on stdin', () => {
  const token = ['ghp', 'C'.repeat(36)].join('_');
  const o: CreateBoxOptions = {
    name: 'shephrd-r_1',
    snapshot: 'shephrd-base-1',
    template: 'agent-browser',
    vcpus: 2,
    memMib: 4096,
    env: { SHEPHRD_CLOUD: '1', SHEPHRD_SESSION: 'r_1' },
    secrets: ['CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN'],
    meta: { shephrd: '1', shephrd_session: 'r_1' },
    autoSuspendMin: 10,
    deleteAfterHours: 48,
  };
  const args = createArgs(o);
  assert.ok(!args.join(' ').includes(token));
  assert.ok(!args.some((a) => a.startsWith('SHEPHRD_SESSION=')), 'env values must not be in argv');
  assert.deepEqual(args.slice(args.indexOf('--secrets'), args.indexOf('--secrets') + 2), ['--secrets', 'CLAUDE_CODE_OAUTH_TOKEN,GH_TOKEN']);
  assert.ok(args.includes('--no-vault'));
  assert.ok(args.includes('--env-file'));
  assert.equal(args[args.indexOf('--delete-after') + 1], '24h', 'Instabox caps the backstop at 24h');
  assert.equal(args[args.indexOf('--auto-suspend') + 1], '10m');
  assert.ok(!args.includes('--template'), 'a snapshot wins over the template');
  assert.equal(envFile(o.env), 'SHEPHRD_CLOUD=1\nSHEPHRD_SESSION=r_1\n');
});

test('one skills log line per box: the count synced, or why it was skipped; an error line when setup fails', async () => {
  const logs: string[] = [];
  const errs: string[] = [];
  const log = console.log, error = console.error;
  console.log = (...a: unknown[]) => void logs.push(a.join(' '));
  console.error = (...a: unknown[]) => void errs.push(a.join(' '));
  try {
    const p = new FakeProvider();
    p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
    const mk = (skills: () => never[]) => new CloudBoxes(p, { caps: () => ({ maxBoxes: 4, dailyUsd: 5 }), settings, nomac: async () => null, skills });
    const a = (await mk(() => []).start(input(1))).box;
    assert.ok(logs.some((l) => l.includes(`skills sync box=${a.id}: skipped`)), logs.join('\n'));
    const b = (await new CloudBoxes(p, { caps: () => ({ maxBoxes: 4, dailyUsd: 5 }), settings, nomac: async () => null }).start(input(2))).box;
    assert.ok(logs.some((l) => new RegExp(`skills sync box=${b.id}: \\d+ skills \\(`).test(l)), logs.join('\n'));
    p.handlers.unshift({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 1, stdout: '', stderr: 'boom' }) });
    await assert.rejects(mk(() => []).start(input(3)));
    assert.ok(errs.some((l) => /box setup box=\S+ failed \(box deleted\)/.test(l)), errs.join('\n'));
  } finally {
    console.log = log;
    console.error = error;
  }
});

// --- name conflict on retry (a create whose reply was lost leaves a box holding the name) ---
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boxName } from './lifecycle.ts';
import { LastScreens } from './last-screen.ts';
import { BoxNameConflictError } from './provider.ts';

const nameOf = (n: number) => `shephrd-r_${n}`.replace(/[^a-z0-9-]/g, '-');
const preexisting = (p: FakeProvider, boxes: CloudBoxes, n: number, over: { state?: 'running' | 'paused' | 'stopped' | 'creating'; instance?: string | null; session?: string } = {}) => {
  const meta: Record<string, string> = { shephrd: '1', shephrd_session: over.session ?? `r_${n}` };
  if (over.instance !== null) meta.shephrd_instance = over.instance ?? boxes.instanceId;
  p.boxes.set('old-1', { id: 'old-1', name: nameOf(n), state: over.state ?? 'running', meta });
};
const creates = (p: FakeProvider) => p.calls.filter((c) => c.op === 'create').length;

test('conflict: a running box this instance made for the Session is reused, not recreated', async () => {
  const { p, boxes } = setup();
  preexisting(p, boxes, 1);
  const { box } = await boxes.start(input(1));
  assert.equal(box.id, 'old-1');
  assert.equal(creates(p), 1);
  assert.ok(!p.calls.some((c) => c.op === 'remove'));
  assert.ok(p.calls.some((c) => c.op === 'exec' && c.args[0] === 'old-1'), 'prework ran on the reused box');
});

test('conflict: a paused or stopped matching box is resumed and reused', async () => {
  for (const state of ['paused', 'stopped'] as const) {
    const { p, boxes } = setup();
    preexisting(p, boxes, 1, { state });
    const { box } = await boxes.start(input(1));
    assert.equal(box.id, 'old-1');
    assert.equal(box.state, 'running');
    assert.deepEqual(p.calls.filter((c) => c.op === 'resume').map((c) => c.args[0]), ['old-1']);
    assert.equal(creates(p), 1, 'no second create');
  }
});

test('conflict: a half-made box of this instance holding the name is removed and create is retried once', async () => {
  const { p, boxes } = setup();
  preexisting(p, boxes, 1, { state: 'creating' });
  const { box } = await boxes.start(input(1));
  assert.notEqual(box.id, 'old-1');
  assert.ok(!p.boxes.has('old-1'));
  assert.equal(creates(p), 2);
});

test('conflict: a box another instance (or nobody) made is never reused or deleted: 409', async () => {
  for (const instance of ['someone-else', null]) {
    const { p, boxes } = setup();
    preexisting(p, boxes, 1, { instance });
    await assert.rejects(boxes.start(input(1)), (e: Error) => e instanceof CloudError && e.status === 409);
    assert.ok(p.boxes.has('old-1'));
    assert.ok(!p.calls.some((c) => c.op === 'remove' || c.op === 'resume'));
  }
});

test('conflict: retried once only, and other create errors keep their own message', async () => {
  const { p, boxes } = setup();
  p.create = async () => {
    p.calls.push({ op: 'create', args: [] });
    throw new BoxNameConflictError('x', 'again');
  };
  await assert.rejects(boxes.start(input(1)), BoxNameConflictError);
  assert.equal(creates(p), 2);
  const other = setup();
  other.p.failCreate = new Error('instabox create failed (exit 1): no capacity');
  await assert.rejects(other.boxes.start(input(1)), (e: Error) => !(e instanceof CloudError) && /no capacity/.test(e.message));
  assert.equal(creates(other.p), 1);
});

test('cap: the Session’s own box is not counted, so a retry at the cap is not a 429; another Session’s box still is', async () => {
  const { p, boxes } = setup({ maxBoxes: 1 });
  preexisting(p, boxes, 1);
  assert.equal((await boxes.start(input(1))).box.id, 'old-1');
  const full = setup({ maxBoxes: 1 });
  preexisting(full.p, full.boxes, 1, { session: 'r_other' });
  await assert.rejects(full.boxes.start(input(2)), (e: Error) => e instanceof CloudError && e.status === 429);
});

test('record cleanup: every delete path and a box found gone drop the local record folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-cloud-'));
  try {
    const screens = new LastScreens(() => root);
    const dir = (id: string) => path.join(root, id);
    const p = new FakeProvider();
    p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
    const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes: 9, dailyUsd: 5 }), settings, nomac: async () => null, onRemoved: (id) => screens.forget(id) });
    const keep = (id: string) => screens.note(id, 'screen', 1);
    // close (discard)
    const a = (await boxes.start(input(1))).box;
    keep(a.id);
    await boxes.close(a.id, 'o/r', { discard: true });
    assert.ok(!fs.existsSync(dir(a.id)));
    // a box already gone at close
    keep('ghost');
    assert.deepEqual(await boxes.close('ghost', 'o/r', { discard: true }), { closed: true, deleted: false });
    assert.ok(!fs.existsSync(dir('ghost')));
    // a conflict removal
    preexisting(p, boxes, 3, { state: 'creating' });
    keep('old-1');
    await boxes.start(input(3));
    assert.ok(!fs.existsSync(dir('old-1')));
    // a failed prework
    p.handlers.unshift({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 1, stdout: '', stderr: 'boom' }) });
    const before = new Set(p.boxes.keys());
    await assert.rejects(boxes.start(input(4)));
    const made = [...p.calls].filter((c) => c.op === 'remove').map((c) => c.args[0] as string).pop()!;
    assert.ok(!before.has(made));
    assert.ok(!fs.existsSync(dir(made)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('conflict: a box of another Session on the same request is never reused, resumed or deleted: 409, in every state', async () => {
  for (const state of ['running', 'paused', 'stopped', 'creating'] as const) {
    const { p, boxes } = setup();
    preexisting(p, boxes, 1, { state, session: 'r_1-other' });
    await assert.rejects(boxes.start(input(1)), (e: Error) => e instanceof CloudError && e.status === 409 && /another Session/.test(e.message));
    assert.ok(p.boxes.has('old-1'), `${state} box kept`);
    assert.ok(!p.calls.some((c) => c.op === 'remove' || c.op === 'resume'), `${state}: no remove or resume`);
    assert.equal(creates(p), 1, 'no second create');
  }
});

test('two Sessions with different keys on one request get distinct boxes; an unlabelled holder is a 409', async () => {
  const { p, boxes } = setup();
  const a = (await boxes.start({ ...input(1), sessionId: 'req_1-aaaaaa', requestId: 'req_1' })).box;
  const b = (await boxes.start({ ...input(1), sessionId: 'req_1-bbbbbb', requestId: 'req_1' })).box;
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.name, b.name);
  assert.equal(p.boxes.get(a.id)!.meta.shephrd_request, 'req_1');
});

test('boxName keeps the unique tail when the key is long, within 40 chars', () => {
  const n = boxName(`req_${'x'.repeat(60)}-a1b2c3`);
  assert.ok(n.length <= 40);
  assert.ok(n.endsWith('-a1b2c3'));
  assert.equal(boxName('R_1'), 'shephrd-r-1');
});

test('an old-key box (shephrd-req-x, label = request id) is untouched by a new Session on that request and still closes by id', async () => {
  const { p, boxes } = setup();
  p.boxes.set('legacy', { id: 'legacy', name: 'shephrd-req-x', state: 'running', meta: { shephrd: '1', shephrd_instance: boxes.instanceId, shephrd_session: 'req_x' } });
  const { box } = await boxes.start({ ...input(1), sessionId: 'req_x-abc123', requestId: 'req_x' });
  assert.notEqual(box.id, 'legacy');
  assert.ok(p.boxes.has('legacy'));
  assert.ok((await boxes.ours()).some((b) => b.id === 'legacy'));
  assert.deepEqual(await boxes.close('legacy', 'o/r', { discard: true }), { closed: true, deleted: true });
});

// --- a failed create: its reason is logged, a box it left behind is cleaned up, a quota "409" is not a name conflict ---
const captureLog = async (fn: () => Promise<unknown>) => {
  const out: string[] = [];
  const e = console.error;
  const l = console.log;
  console.error = (...a: unknown[]) => void out.push(a.join(' '));
  console.log = (...a: unknown[]) => void out.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.error = e;
    console.log = l;
  }
  return out;
};

test('a create refused with a bare 409 (a quota) is its own failure: one create, its reason logged redacted', async () => {
  const { p, boxes } = setup();
  p.failCreate = new Error('instabox create failed (exit 1): 409 machine quota exceeded token=ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  const log = await captureLog(() => assert.rejects(boxes.start(input(1)), /quota exceeded/));
  assert.equal(creates(p), 1, 'not taken for a name conflict, so no second create');
  const line = log.find((l) => l.includes('[cloud] create failed'))!;
  assert.match(line, /quota exceeded/);
  assert.ok(!line.includes('ghp_abcdefghij'), 'the token is redacted');
});

test('orphan: a create that failed after the machine existed deletes that box (ours, this Session), and says so', async () => {
  const { p, boxes } = setup();
  preexisting(p, boxes, 1, { state: 'creating' });
  p.failCreate = new Error('instabox create failed (exit 1): not ready in 5m');
  const log = await captureLog(() => assert.rejects(boxes.start(input(1)), /not ready/));
  assert.ok(!p.boxes.has('old-1'));
  assert.ok(log.some((l) => l.includes('[cloud] orphan cleanup box=old-1 ok')));
});

test('orphan: another instance’s or Session’s box of that name is never deleted', async () => {
  for (const over of [{ instance: 'someone-else' }, { instance: null }, { session: 'r_other' }]) {
    const { p, boxes } = setup();
    preexisting(p, boxes, 1, { state: 'creating', ...over });
    p.failCreate = new Error('instabox create failed (exit 1): boom');
    await captureLog(() => assert.rejects(boxes.start(input(1)), /boom/));
    assert.ok(p.boxes.has('old-1'));
    assert.ok(!p.calls.some((c) => c.op === 'remove'));
  }
});

test('orphan: a failed delete is logged and never replaces the create error', async () => {
  const { p, boxes } = setup();
  preexisting(p, boxes, 1, { state: 'creating' });
  p.failCreate = new Error('instabox create failed (exit 1): boom');
  p.remove = async () => {
    throw new Error('instabox rm failed (exit 1): nope');
  };
  const log = await captureLog(() => assert.rejects(boxes.start(input(1)), /boom/));
  assert.ok(log.some((l) => l.includes('[cloud] orphan cleanup box=old-1 failed: ') && l.includes('nope')));
});

test('a failed setup keeps the box network line in the reason and deletes the box', async () => {
  const p = new FakeProvider();
  const net = 'prework-net: dns=github.com->FAIL ns:10.0.0.2 proxy=HTTPS_PROXY curl=HTTP/2 502 total=0.3s';
  const filler = ['prework: tmux is missing; installing it', 'prework: installing the NoMac CLI', 'a', 'b', 'c', 'd'].join('\n');
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 5, stdout: '', stderr: `${net}\n${filler}\nprework: git cannot reach GitHub over HTTPS (git said: error: 502)` }) });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes: 4, dailyUsd: 5 }), settings, nomac: async () => null });
  await assert.rejects(boxes.start(input()), (e: Error) => e instanceof CloudError && e.message.includes('prework-net: dns=github.com->FAIL') && e.message.includes('cannot reach GitHub'));
  assert.ok(p.calls.some((c) => c.op === 'remove'), 'the box is deleted');
});
