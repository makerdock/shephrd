import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CLOUD_CALLS, type Loopback } from './calls.ts';
import { fakeBoxes, newBoxHome } from './fake-box.ts';

/**
 * `publish_artifact` from a box with a `path` uploads an HTML page and its assets to this server and publishes them as the
 * box's mirror pane (so the artifact lands in that pane's Workspace and Project; `artifacts/routes.ts` scopes by pane).
 * A plan-lens page is far over the 32 KB an inline `content` argument may carry, so `path` is how it gets here.
 */
test('an HTML page with its assets is pulled out of the box and published as the mirror pane', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-html-')));
  const boxes = fakeBoxes();
  const box = (await boxes.provider.create({ name: 'b', snapshot: null, template: 't', vcpus: 1, memMib: 512, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 })).id;
  const home = newBoxHome(tmp, 'box');
  boxes.homes.set(box, home);
  const site = path.join(home, 'plan');
  fs.mkdirSync(path.join(site, 'assets'), { recursive: true });
  const html = `<!doctype html><link rel="stylesheet" href="assets/app.css"><h1>Plan</h1>${'x'.repeat(100_000)}`; // well over 32 KB
  fs.writeFileSync(path.join(site, 'index.html'), html);
  fs.writeFileSync(path.join(site, 'assets/app.css'), 'h1{color:teal}');
  fs.writeFileSync(path.join(site, '.secret'), 'never');

  const seen: { paneId: string; body: Record<string, unknown>; files: Record<string, string> }[] = [];
  const loopback: Loopback = async (req) => {
    // The route would publish this staged folder now; read it before the handler removes it.
    const dir = String(req.body?.path);
    const files: Record<string, string> = {};
    const walk = (d: string) => {
      for (const n of fs.readdirSync(d)) {
        const f = path.join(d, n);
        fs.statSync(f).isDirectory() ? walk(f) : (files[path.relative(dir, f)] = fs.readFileSync(f, 'utf8'));
      }
    };
    walk(dir);
    seen.push({ paneId: req.paneId, body: req.body ?? {}, files });
    return { status: 200, body: { id: 'art-0123456789ab' } };
  };

  const res = await CLOUD_CALLS.publish_artifact!.handler!({ title: 'Plan', kind: 'plan', path: site, cwd: home }, { paneId: 'wC:p1', boxId: box, provider: boxes.provider, loopback });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.paneId, 'wC:p1', 'published as the box’s mirror pane, so scoped to its Workspace');
  assert.equal(seen[0]!.body.title, 'Plan');
  assert.ok(!String(seen[0]!.body.path).startsWith(home), 'the box path is never resolved on the server');
  assert.deepEqual(Object.keys(seen[0]!.files).sort(), ['assets/app.css', 'index.html'], 'the page and its asset, no dotfile');
  assert.equal(seen[0]!.files['index.html'], html);
  assert.ok(!fs.existsSync(String(seen[0]!.body.path)), 'the staging folder is removed');
});
