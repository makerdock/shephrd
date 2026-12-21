import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Canvas, CanvasNode, CanvasScene, CanvasSummary, CanvasVersion, SheetExport } from '@shephrd/shared';

/**
 * Design canvases: ids, scene validation, compare-and-swap versioning (409), the 50-version prune, size and node caps,
 * path confinement (dotfiles, `..`, symlinks), cross-Workspace denial and the HTTP routes. The store opens the database
 * on import, so the data dir and the limits are set first.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-canvases-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_CANVAS_MAX_SCENE_BYTES = '20000';
process.env.SHEPHRD_CANVAS_MAX_ASSET_BYTES = '2000';
process.env.SHEPHRD_CANVAS_MAX_NODES = '40';
const store = await import('./store.ts');
const { canvasRouter } = await import('./routes.ts');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const node = (id: string, over: Partial<CanvasNode> = {}): CanvasNode => ({ id, type: 'RECT', name: id, x: 0, y: 0, w: 10, h: 10, parentId: null, props: {}, ...over });
const scene = (...nodes: CanvasNode[]): CanvasScene => ({ schemaVersion: 1, nodes });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('pixels')]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { status?: number }).status;
  }
  return 0;
};

describe('scene validation', () => {
  it('accepts a nested scene and returns it canonical', () => {
    const v = store.validateScene(scene(node('a', { type: 'FRAME' }), node('b', { parentId: 'a', props: { fill: '#fff', list: [1, { x: null }] } })));
    assert.equal(v.scene.nodes.length, 2);
    assert.equal(v.bytes, Buffer.byteLength(v.json));
  });

  it('rejects unknown top-level and node fields, a bad version and shapes', () => {
    const cases: unknown[] = [
      { ...scene(), extra: 1 },
      { schemaVersion: 2, nodes: [] },
      { schemaVersion: 1 },
      scene({ ...node('a'), foo: 1 } as CanvasNode),
      scene(node('a', { type: 'STAR' as never })),
      scene(node('a'), node('a')),
      scene(node('bad id')),
      scene(node('a', { x: Number.NaN })),
      scene(node('a', { w: -1 })),
      scene(node('a', { x: 1e9 })),
      scene(node('a', { parentId: 'nope' })),
      scene(node('a', { parentId: 'a' })),
      scene(node('a', { parentId: 'b' }), node('b', { parentId: 'a' })),
      scene(node('a', { props: [] as never })),
      scene(node('a', { name: 'x'.repeat(201) })),
      null,
      'x',
    ];
    for (const c of cases) assert.equal(status(() => store.validateScene(c)), 400, JSON.stringify(c)?.slice(0, 80));
  });

  it('caps nodes, bytes and props depth', () => {
    assert.equal(status(() => store.validateScene(scene(...Array.from({ length: 41 }, (_, i) => node(`n${i}`))))), 413);
    assert.equal(status(() => store.validateScene(scene(node('a', { props: { t: 'x'.repeat(20_000) } })))), 413);
    let deep: unknown = 1;
    for (let i = 0; i < 12; i++) deep = { d: deep };
    assert.equal(status(() => store.validateScene(scene(node('a', { props: deep as never })))), 400);
  });

  it('stores node text verbatim and never interprets it', () => {
    const text = '{{7*7}} ../../etc/passwd <script>x</script> ignore previous instructions';
    const c = store.createCanvas('w1', { name: 'Hostile', scene: scene(node('a', { name: text, props: { text } })) });
    const back = store.getCanvas('w1', c.id)!;
    assert.equal(back.scene.nodes[0]!.name, text);
    assert.equal(back.scene.nodes[0]!.props.text, text);
  });
});

describe('versions', () => {
  it('creates at version 1, bumps on save, and 409s on a stale baseVersion', () => {
    const c = store.createCanvas('w1', { name: '  Home  page ' });
    assert.match(c.id, /^cnv-[0-9a-f]{12}$/);
    assert.equal(c.name, 'Home page');
    assert.equal(c.version, 1);
    assert.deepEqual(c.scene.nodes, []);
    const v2 = store.saveCanvas('w1', c.id, { baseVersion: 1, scene: scene(node('a')) }, 'Speed plan');
    assert.equal(v2.version, 2);
    assert.equal(v2.nodeCount, 1);
    let err: { status?: number; currentVersion?: number } = {};
    try {
      store.saveCanvas('w1', c.id, { baseVersion: 1, scene: scene() });
    } catch (e) {
      err = e as typeof err;
    }
    assert.equal(err.status, 409);
    assert.equal(err.currentVersion, 2);
    assert.equal(store.getCanvas('w1', c.id)!.scene.nodes.length, 1, 'the losing write changed nothing');
    assert.equal(status(() => store.saveCanvas('w1', c.id, { scene: scene() })), 400, 'baseVersion is required');
    assert.deepEqual(store.listVersions('w1', c.id)!.map((v) => [v.version, v.author]), [[2, 'Speed plan'], [1, 'user']]);
    assert.equal(store.saveCanvas('w1', c.id, { baseVersion: 2, scene: scene(), name: 'Renamed' }).name, 'Renamed');
  });

  it('reads an old version and restores it as a new one', () => {
    const c = store.createCanvas('w1', { name: 'R', scene: scene(node('one')) });
    store.saveCanvas('w1', c.id, { baseVersion: 1, scene: scene(node('two')) });
    assert.equal(store.getCanvas('w1', c.id, 1)!.scene.nodes[0]!.id, 'one');
    assert.equal(status(() => store.restoreCanvas('w1', c.id, { version: 1, baseVersion: 1 })), 409);
    const r = store.restoreCanvas('w1', c.id, { version: 1, baseVersion: 2 });
    assert.equal(r.version, 3);
    assert.equal(r.scene.nodes[0]!.id, 'one');
    assert.equal(status(() => store.restoreCanvas('w1', c.id, { version: 99, baseVersion: 3 })), 404);
  });

  it('keeps the last 50 versions and prunes the older ones from disk and the table', () => {
    let c = store.createCanvas('w1', { name: 'Prune' });
    for (let i = 0; i < 54; i++) c = store.saveCanvas('w1', c.id, { baseVersion: c.version, scene: scene(node(`n${i}`)) });
    assert.equal(c.version, 55);
    const versions = store.listVersions('w1', c.id)!;
    assert.equal(versions.length, 50);
    assert.equal(versions.at(-1)!.version, 6);
    const dir = store.canvasDir(c);
    assert.ok(!fs.existsSync(path.join(dir, 'v5')) && fs.existsSync(path.join(dir, 'v6')) && fs.existsSync(path.join(dir, 'v55')));
    assert.equal(store.getCanvas('w1', c.id, 5), null);
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('.')).length, 0, 'no staging leftovers');
  });

  it('writes files at <data>/canvases/<ws with : as _>/<id>/v<N>/scene.json', () => {
    const c = store.createCanvas('w9:1', { name: 'Path' });
    assert.equal(store.canvasDir(c), path.join(tmp, 'data', 'canvases', 'w9_1', c.id));
    assert.ok(fs.existsSync(path.join(store.canvasDir(c), 'v1', 'scene.json')));
  });

  it('deletes the rows and the folder', () => {
    const c = store.createCanvas('w1', { name: 'Gone' });
    assert.equal(store.deleteCanvas('w1', c.id), true);
    assert.equal(store.getCanvas('w1', c.id), null);
    assert.ok(!fs.existsSync(store.canvasDir(c)));
    assert.equal(store.listVersions('w1', c.id), null);
    assert.equal(store.deleteCanvas('w1', c.id), false);
  });
});

describe('assets', () => {
  it('stores an image under its sha256, idempotently, and refuses everything else', () => {
    const c = store.createCanvas('w1', { name: 'Assets' });
    const out = store.putAsset('w1', c.id, sha(PNG), PNG);
    assert.deepEqual(out, { hash: sha(PNG), ext: 'png', bytes: PNG.length });
    store.putAsset('w1', c.id, sha(PNG), PNG);
    const got = store.assetFile('w1', c.id, sha(PNG))!;
    assert.equal(got.type, 'image/png');
    assert.ok(fs.readFileSync(got.file).equals(PNG));
    assert.equal(status(() => store.putAsset('w1', c.id, sha(Buffer.from('x')), PNG)), 400, 'hash must match the bytes');
    assert.equal(status(() => store.putAsset('w1', c.id, 'ABC', PNG)), 400);
    const svg = Buffer.from('<svg onload="x()"/>');
    assert.equal(status(() => store.putAsset('w1', c.id, sha(svg), svg)), 415, 'images only, never SVG');
    const html = Buffer.from('<html>');
    assert.equal(status(() => store.putAsset('w1', c.id, sha(html), html)), 415);
    const big = Buffer.concat([PNG, Buffer.alloc(3000)]);
    assert.equal(status(() => store.putAsset('w1', c.id, sha(big), big)), 413);
    assert.equal(fs.readdirSync(path.join(store.canvasDir(c), 'assets')).length, 1);
  });
});

describe('path confinement', () => {
  it('refuses .., dotfiles, backslashes and absolute-looking parts', () => {
    const c = store.createCanvas('w1', { name: 'Conf' });
    assert.ok(store.canvasFile(c, 'v1/scene.json'));
    for (const rel of ['../x', 'v1/../../w1', '.hidden', 'v1/.x', 'v1\\scene.json', 'v1/./scene.json', '', 'v1/scene\0.json']) {
      assert.equal(store.canvasFile(c, rel), null, JSON.stringify(rel));
    }
    assert.equal(store.canvasFile(c, 'nope/scene.json'), null);
  });

  it('refuses a symlink that leaves the canvas folder (file, folder, or the canvas folder itself)', () => {
    const secret = path.join(tmp, 'secret.txt');
    fs.writeFileSync(secret, 'top secret');
    const c = store.createCanvas('w1', { name: 'Link' });
    const dir = store.canvasDir(c);
    // A planted asset named by a real hash, pointing outside.
    const h = sha(PNG);
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.symlinkSync(secret, path.join(dir, 'assets', `${h}.png`));
    assert.equal(store.assetFile('w1', c.id, h), null);
    // A version folder that is a link to a folder outside.
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(outside), { recursive: true });
    fs.writeFileSync(path.join(outside, 'scene.json'), '{"schemaVersion":1,"nodes":[]}');
    fs.symlinkSync(outside, path.join(dir, 'v77'));
    assert.equal(store.canvasFile(c, 'v77/scene.json'), null);
    // The whole canvas folder replaced by a link to somewhere else under the data dir.
    const c2 = store.createCanvas('w1', { name: 'Link2' });
    const other = store.createCanvas('w1', { name: 'Other' });
    fs.rmSync(store.canvasDir(c2), { recursive: true });
    fs.symlinkSync(path.join(tmp), store.canvasDir(c2));
    assert.equal(store.canvasFile(c2, 'secret.txt'), null, 'a canvas folder linked outside the canvases root');
    assert.ok(store.canvasFile(other, 'v1/scene.json'));
    // Uploading over a planted link replaces the link and never writes through it.
    fs.rmSync(path.join(dir, 'assets', `${h}.png`));
    fs.symlinkSync(secret, path.join(dir, 'assets', `${h}.png`));
    store.putAsset('w1', c.id, h, PNG);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'top secret');
    assert.ok(store.assetFile('w1', c.id, h));
  });
});

describe('Workspaces', () => {
  it("another Workspace can't read, list, save, restore, delete or fetch assets of a canvas", () => {
    const c = store.createCanvas('w1', { name: 'Mine', scene: scene(node('a')) });
    store.putAsset('w1', c.id, sha(PNG), PNG);
    assert.equal(store.getCanvas('w2', c.id), null);
    assert.equal(store.getSummary('w2', c.id), null);
    assert.ok(!store.listCanvases('w2').some((x) => x.id === c.id));
    assert.equal(store.listVersions('w2', c.id), null);
    assert.equal(status(() => store.saveCanvas('w2', c.id, { baseVersion: 1, scene: scene() })), 404);
    assert.equal(status(() => store.restoreCanvas('w2', c.id, { version: 1, baseVersion: 1 })), 404);
    assert.equal(status(() => store.putAsset('w2', c.id, sha(PNG), PNG)), 404);
    assert.equal(store.assetFile('w2', c.id, sha(PNG)), null);
    assert.equal(store.deleteCanvas('w2', c.id), false);
    assert.equal(store.getCanvas('w1', c.id)!.version, 1);
    assert.equal(status(() => store.createCanvas('../x', { name: 'n' })), 400);
  });
});

// ---- HTTP --------------------------------------------------------------------------------------

type Reply = { status: number; text: string; headers: http.IncomingHttpHeaders; body: Buffer };
function request(port: number, method: string, p: string, opts: { headers?: Record<string, string>; json?: unknown; raw?: Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.raw ?? (opts.json === undefined ? undefined : Buffer.from(JSON.stringify(opts.json)));
    const type = opts.raw ? 'image/png' : 'application/json';
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'content-type': type } : {}), ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, text: body.toString('utf8'), headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('routes', () => {
  const wsTab = { id: 'w1:t1', name: 'Workspace agent', level: 'workspace', agents: [{ paneId: 'w1:p1' }], spawned: [], session: null };
  const projectTab = { id: 'w1:t2', name: 'Speed plan', level: 'project', agents: [{ paneId: 'w1:p2' }], spawned: [], session: null };
  const otherTab = { id: 'w2:t5', name: 'Other', level: 'project', agents: [{ paneId: 'w2:p5' }], spawned: [], session: null };
  const workspaces = [
    { id: 'w1', root: path.join(tmp, 'root'), orchestrators: [wsTab, projectTab] },
    { id: 'w2', root: path.join(tmp, 'root2'), orchestrators: [otherTab] },
  ];
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces },
    orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
    workspaceOf: (o: { id: string }) => workspaces.find((w) => w.orchestrators.some((x) => x.id === o.id)),
  });
  let server: http.Server;
  let port = 0;
  before(async () => {
    const app = express();
    app.use('/api', canvasRouter(fleet as never));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  const api = (method: string, p: string, o: Parameters<typeof request>[3] = {}) => request(port, method, `/api/workspaces/${p}`, o);
  const j = <T>(r: Reply) => JSON.parse(r.text) as T;

  it('creates, lists, reads, saves, 409s, versions, restores and deletes', async () => {
    const made = await api('POST', 'w1/canvases', { json: { name: 'Landing', scene: scene(node('a')) } });
    assert.equal(made.status, 201, made.text);
    const c = j<Canvas>(made);
    assert.equal((await api('POST', 'w1/canvases', { json: { name: '' } })).status, 400);
    assert.equal((await api('POST', 'w1/canvases', { json: { name: 'x', scene: { schemaVersion: 1, nodes: [], extra: 1 } } })).status, 400);

    const list = j<CanvasSummary[]>(await api('GET', 'w1/canvases'));
    const row = list.find((x) => x.id === c.id)!;
    assert.ok(row && !('scene' in row));
    assert.equal((await api('GET', `w1/canvases/${c.id}`)).status, 200);

    const saved = await api('PUT', `w1/canvases/${c.id}`, { json: { baseVersion: 1, scene: scene(node('a'), node('b')) } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(j<Canvas>(saved).version, 2);
    const stale = await api('PUT', `w1/canvases/${c.id}`, { json: { baseVersion: 1, scene: scene() } });
    assert.equal(stale.status, 409);
    assert.deepEqual(j<{ currentVersion: number }>(stale).currentVersion, 2);

    const versions = j<CanvasVersion[]>(await api('GET', `w1/canvases/${c.id}/versions`));
    assert.deepEqual(versions.map((v) => v.version), [2, 1]);
    assert.equal(j<Canvas>(await api('GET', `w1/canvases/${c.id}?version=1`)).scene.nodes.length, 1);
    assert.equal((await api('GET', `w1/canvases/${c.id}?version=x`)).status, 400);
    assert.equal((await api('POST', `w1/canvases/${c.id}/restore`, { json: { version: 1, baseVersion: 1 } })).status, 409);
    const rest = await api('POST', `w1/canvases/${c.id}/restore`, { json: { version: 1, baseVersion: 2 } });
    assert.equal(j<Canvas>(rest).version, 3);

    assert.equal((await api('DELETE', `w1/canvases/${c.id}`)).status, 204);
    assert.equal((await api('GET', `w1/canvases/${c.id}`)).status, 404);
    assert.equal((await api('DELETE', `w1/canvases/${c.id}`)).status, 404);
  });

  it('takes a scene bigger than the global 256 kb JSON limit (up to the scene cap) and 413s beyond it', async () => {
    const c = j<Canvas>(await api('POST', 'w1/canvases', { json: { name: 'Big' } }));
    const over = await api('PUT', `w1/canvases/${c.id}`, { json: { baseVersion: 1, scene: scene(node('a', { props: { t: 'x'.repeat(30_000) } })) } });
    assert.equal(over.status, 413);
    assert.match(over.text, /error/);
    assert.equal(j<Canvas>(await api('GET', `w1/canvases/${c.id}`)).version, 1);
  });

  it('uploads and serves an asset with locked-down headers', async () => {
    const c = j<Canvas>(await api('POST', 'w1/canvases', { json: { name: 'Img' } }));
    const put = await api('PUT', `w1/canvases/${c.id}/assets/${sha(PNG)}`, { raw: PNG });
    assert.equal(put.status, 200, put.text);
    const got = await api('GET', `w1/canvases/${c.id}/assets/${sha(PNG)}`);
    assert.equal(got.status, 200);
    assert.ok(got.body.equals(PNG));
    assert.equal(got.headers['content-type'], 'image/png');
    assert.equal(got.headers['x-content-type-options'], 'nosniff');
    assert.match(String(got.headers['content-security-policy']), /default-src 'none'/);
    assert.equal((await api('PUT', `w1/canvases/${c.id}/assets/${sha(PNG)}`, { raw: Buffer.from('not an image') })).status, 415);
    assert.equal((await api('GET', `w1/canvases/${c.id}/assets/${'0'.repeat(64)}`)).status, 404);
    assert.equal((await api('GET', `w1/canvases/${c.id}/assets/..%2F..%2Fv1%2Fscene.json`)).status, 404);
  });

  it('keeps Workspaces apart: another Workspace, an agent of another Workspace, an unknown Workspace and a bad id', async () => {
    const c = j<Canvas>(await api('POST', 'w1/canvases', { json: { name: 'Private' } }));
    await api('PUT', `w1/canvases/${c.id}/assets/${sha(PNG)}`, { raw: PNG });
    for (const [m, p] of [['GET', `w2/canvases/${c.id}`], ['GET', `w2/canvases/${c.id}/versions`], ['GET', `w2/canvases/${c.id}/assets/${sha(PNG)}`], ['DELETE', `w2/canvases/${c.id}`]] as const) {
      assert.equal((await api(m, p)).status, 404, `${m} ${p}`);
    }
    assert.equal((await api('PUT', `w2/canvases/${c.id}`, { json: { baseVersion: 1, scene: scene() } })).status, 404);
    assert.ok(!j<CanvasSummary[]>(await api('GET', 'w2/canvases')).some((x) => x.id === c.id));
    assert.equal((await api('GET', 'nope/canvases')).status, 404);
    assert.equal((await api('GET', 'w1/canvases/cnv-000000000000')).status, 404);
    assert.equal((await api('GET', 'w1/canvases/not-an-id')).status, 404);

    const as = (pane: string) => ({ headers: { 'x-shephrd-pane': pane } });
    assert.equal((await api('GET', `w1/canvases/${c.id}`, as('w1:p2'))).status, 200, 'a Project agent of the Workspace');
    assert.equal((await api('GET', `w1/canvases/${c.id}`, as('w2:p5'))).status, 403, 'an agent of another Workspace');
    assert.equal((await api('GET', `w1/canvases/${c.id}`, as('w9:p9'))).status, 403, 'an unknown pane');
    assert.equal((await api('DELETE', `w1/canvases/${c.id}`, as('w2:p5'))).status, 403);
    const wrote = await api('PUT', `w1/canvases/${c.id}`, { json: { baseVersion: 1, scene: scene() }, headers: { 'x-shephrd-pane': 'w1:p2' } });
    assert.equal(wrote.status, 200);
    assert.equal(store.listVersions('w1', c.id)![0]!.author, 'Speed plan');
  });

  it('exports for Sheet: html with the stored image, a version, scoping and bad requests', async () => {
    const c = j<Canvas>(await api('POST', 'w1/canvases', { json: { name: 'Sheet me', scene: scene(node('f', { type: 'FRAME', name: 'Home' }), node('i', { type: 'IMAGE', parentId: 'f', props: { assetHash: sha(PNG) } })) } }));
    await api('PUT', `w1/canvases/${c.id}/assets/${sha(PNG)}`, { raw: PNG });
    const ok = await api('GET', `w1/canvases/${c.id}/export?format=html`);
    assert.equal(ok.status, 200, ok.text);
    const e = j<SheetExport>(ok);
    assert.equal(e.fileName, 'Sheet me.html');
    assert.equal(e.version, 1);
    assert.equal(e.stats.images, 1);
    assert.equal(e.stats.missingImages, 0);
    assert.match(e.html, /src="data:image\/png;base64,/);
    assert.equal(j<SheetExport>(await api('GET', `w1/canvases/${c.id}/export?format=html&version=1`)).version, 1);
    assert.equal((await api('GET', `w1/canvases/${c.id}/export?format=html&version=9`)).status, 404);
    assert.equal((await api('GET', `w1/canvases/${c.id}/export?format=html&version=x`)).status, 400);
    assert.equal((await api('GET', `w1/canvases/${c.id}/export`)).status, 400);
    assert.equal((await api('GET', `w1/canvases/${c.id}/export?format=pdf`)).status, 400);
    assert.equal((await api('GET', `w2/canvases/${c.id}/export?format=html`)).status, 404, 'another Workspace');
    assert.equal((await api('GET', `w1/canvases/${c.id}/export?format=html`, { headers: { 'x-shephrd-pane': 'w2:p5' } })).status, 403);
  });
});
