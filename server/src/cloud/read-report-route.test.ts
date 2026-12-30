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
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-readreport-')));
const { fakeBoxes, newBoxHome } = await import('./fake-box.ts');
const boxes = fakeBoxes();
const opts = (name: string) => ({ name, snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 });
const projectBox = (await boxes.provider.create(opts('rr-project'))).id;
const wsBox = (await boxes.provider.create(opts('rr-workspace'))).id;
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


const get = (pane: string, id: string) => core.appCall('GET', `/api/mcp/reports/${encodeURIComponent(id)}`, undefined, pane);
const findings = Array.from({ length: 300 }, (_, i) => `${i + 1}. FAIL (item ${i}): the kill-guard is bypassable.`).join('\n');

test('a delivered report is readable in full by the Workspace agent, through the real routers', async () => {
  const d = await core.appCall('POST', '/api/mcp/report', { status: 'delivered', outcome: 'ops', summary: 'Tested #643', details: findings, link: 'https://github.com/a/b/pull/643' }, PROJECT_PANE);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const byTab = await get(WS_PANE, PROJECT_TAB);
  assert.equal(byTab.status, 200, JSON.stringify(byTab.body));
  assert.equal(byTab.body.delivery.details, findings);
  assert.equal(byTab.body.truncated, false);
  const byReq = await get(WS_PANE, byTab.body.requestId);
  assert.equal(byReq.body.delivery.details, findings);
});

test('read_report is for the Workspace agent: a Project agent gets 403; an unknown id is 404', async () => {
  assert.equal((await get(PROJECT_PANE, PROJECT_TAB)).status, 403);
  assert.equal((await get(WS_PANE, 'wP:t-nobody')).status, 404);
});
