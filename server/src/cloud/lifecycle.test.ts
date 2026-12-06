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
    assert.ok(errs.some((l) => /skills sync box=\S+ failed/.test(l)), errs.join('\n'));
  } finally {
    console.log = log;
    console.error = error;
  }
});
