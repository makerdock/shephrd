import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

/**
 * The Session todo tools over the real routers (parity-harness.ts): a Project agent keeps its own list, the Workspace
 * agent edits another Session's (and the Session is told, the item says who added it), a Project agent can't reach a
 * list that isn't its own, and a Session can't report delivered while an item is open.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-todos-')));
const { fakeBoxes, newBoxHome } = await import('./fake-box.ts');
const boxes = fakeBoxes();
const opts = (name: string) => ({ name, snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 });
const projectBox = (await boxes.provider.create(opts('todos-project'))).id;
const wsBox = (await boxes.provider.create(opts('todos-workspace'))).id;
boxes.homes.set(projectBox, newBoxHome(tmp, 'box-project'));
boxes.homes.set(wsBox, newBoxHome(tmp, 'box-workspace'));
const { startParityCore, PROJECT_PANE, WS_PANE, PROJECT_TAB } = await import('./parity-harness.ts');
const core = await startParityCore({ provider: boxes.provider, dir: path.join(tmp, 'core'), boxes: { project: projectBox, workspace: wsBox } });

after(async () => {
  await core.close();
  // The bridge's timers would keep the process open; the suite is over.
  setTimeout(() => process.exit(), 100).unref?.();
  setTimeout(() => process.exit(), 2000);
});

const call = (pane: string, tool: string, body: Record<string, unknown> = {}) => core.appCall('POST', `/api/mcp/todos/${tool}`, body, pane);

test('a Project agent writes its first list, and its own edits are the agent’s', async () => {
  const add = await call(PROJECT_PANE, 'add', { titles: ['Read the code', 'Write the store', 'Open the PR'] });
  assert.equal(add.status, 200);
  assert.deepEqual(add.body.added, ['s1', 's2', 's3']);
  assert.equal(add.body.open, 3);
  const up = await call(PROJECT_PANE, 'update', { id: 's1', status: 'in_progress' });
  assert.equal(up.body.todos[0].status, 'in_progress');
  assert.equal(up.body.todos[0].addedBy, 'agent');
});

test('the Workspace agent reads and edits any Session’s list; items say who added them', async () => {
  const list = await call(WS_PANE, 'list', { session: PROJECT_TAB });
  assert.equal(list.status, 200);
  assert.equal(list.body.todos.length, 3);
  const add = await call(WS_PANE, 'add', { session: PROJECT_TAB, title: 'Also check the iPhone', fromUser: true });
  assert.equal(add.status, 200);
  assert.equal(add.body.todos.at(-1).addedBy, 'user');
  const orch = await call(WS_PANE, 'add', { session: PROJECT_TAB, title: 'Tell the user when it lands' });
  assert.equal(orch.body.todos.at(-1).addedBy, 'orchestrator');
  const mine = await call(PROJECT_PANE, 'list');
  assert.equal(mine.body.todos.length, 5, 'the Session sees what the orchestrator added');
});

test('decline needs a reason; a bad id is a 404', async () => {
  const none = await call(PROJECT_PANE, 'decline', { id: 's2' });
  assert.equal(none.status, 400);
  assert.match(none.body.error, /reason is required/);
  const ok = await call(WS_PANE, 'decline', { session: PROJECT_TAB, id: 's2', reason: 'The user dropped it' });
  assert.equal(ok.body.todos[1].status, 'declined');
  assert.equal((await call(PROJECT_PANE, 'update', { id: 's99', status: 'done' })).status, 404);
});

test('a Project agent can only name its own Session', async () => {
  const other = await call(PROJECT_PANE, 'list', { session: 'wP:t99' });
  assert.equal(other.status, 403);
  assert.equal((await call(WS_PANE, 'list', { session: 'wP:t99' })).status, 404);
});

test('delivered and done are refused while an item is pending or in progress', async () => {
  const refused = await core.appCall('POST', '/api/mcp/report', { status: 'delivered', summary: 'All done.' }, PROJECT_PANE);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /still has \d+ unfinished/);
  const done = await core.appCall('POST', '/api/mcp/report', { status: 'done', summary: 'All done.' }, PROJECT_PANE);
  assert.equal(done.status, 409);
  // A progress report is never held back.
  assert.equal((await core.appCall('POST', '/api/mcp/report', { status: 'progress', summary: 'Halfway.' }, PROJECT_PANE)).status, 200);
});

test('a Worker’s done report is not held back by its Project’s open list', async () => {
  // A Worker: a pane outside the Project's tab, stamped with its spawner (`fleet_parent`).
  const WORKER_PANE = 'wP:p90';
  const real = core.fleet.herdrAgent.bind(core.fleet);
  core.fleet.herdrAgent = (paneId: string) => (paneId === WORKER_PANE ? ({ agent: 'claude', pane_id: WORKER_PANE, tokens: { fleet_parent: PROJECT_PANE } } as never) : real(paneId));
  try {
    assert.equal((await call(PROJECT_PANE, 'list')).body.open > 0, true, 'the Project’s list is still open');
    // It has no list of its own to finish or decline…
    assert.equal((await call(WORKER_PANE, 'list')).status, 403);
    assert.equal((await call(WORKER_PANE, 'update', { id: 's1', status: 'done' })).status, 403);
    // …so its report goes through, while the Project's own is still refused.
    const done = await core.appCall('POST', '/api/mcp/report', { status: 'done', summary: 'Subtask finished.' }, WORKER_PANE);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await core.appCall('POST', '/api/mcp/report', { status: 'done', summary: 'All done.' }, PROJECT_PANE)).status, 409);
  } finally {
    core.fleet.herdrAgent = real;
  }
});
