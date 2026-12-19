import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Artifact, ServerEvent } from '@shephrd/shared';

/**
 * HTML artifacts: publish (file, Markdown, folder, inline), the source-root rule, republish ownership, the file lookup's
 * traversal refusals, the Markdown renderer's escaping, and the HTTP routes (list, serve with the CSP, MCP publish
 * scoped by pane) against a stand-in Fleet. The store opens the database on import, so the data dir is set first.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-artifacts-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
// Everything here is under the temp dir, so the temp-dir roots would allow it all.
process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
const store = await import('./store.ts');
const md = await import('./markdown.ts');
const { artifactRouter, ARTIFACT_CSP, withMetaCsp } = await import('./routes.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text: string | Buffer) => {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
};
const checkout = path.join(tmp, 'wt');
fs.mkdirSync(checkout, { recursive: true });
const pub = (over: Partial<import('./store.ts').Publisher> = {}): import('./store.ts').Publisher => ({
  workspaceId: 'w1',
  orchestratorId: 'w1:t2',
  ownerName: 'Speed plan',
  isWorkspaceAgent: false,
  roots: [checkout],
  ...over,
});
const read = (a: Artifact, rel = '') => fs.readFileSync(store.artifactFile(a, rel)!, 'utf8');

describe('publish', () => {
  it('copies a single HTML file into the data dir, so it outlives the worktree', () => {
    write('wt/report.html', '<!doctype html><html><head><title>R</title></head><body><h1>Report</h1></body></html>');
    const { artifact, replaced } = store.publishArtifact({ title: 'Report', path: 'report.html', cwd: checkout, kind: 'report' }, pub());
    assert.equal(replaced, false);
    assert.match(artifact.id, /^art-[0-9a-f]{12}$/);
    assert.equal(artifact.format, 'html');
    assert.equal(artifact.files, 1);
    assert.equal(artifact.version, 1);
    assert.equal(artifact.path, `/api/artifacts/${artifact.id}/`);
    fs.rmSync(path.join(checkout, 'report.html'));
    assert.match(read(artifact), /<h1>Report<\/h1>/);
    assert.ok(store.artifactDir(artifact).startsWith(path.join(tmp, 'data', 'artifacts', 'w1')));
  });

  it('publishes a 10 MB page (a plan-lens page with Mermaid inlined is ~2.6 MB)', () => {
    assert.ok(store.LIMITS.bytes >= 10 * 1024 * 1024, `${store.LIMITS.bytes}`);
    write('wt/big.html', `<!doctype html><html><head><title>Big</title></head><body><script>${'x'.repeat(10 * 1024 * 1024)}</script></body></html>`);
    const { artifact } = store.publishArtifact({ title: 'Big page', path: 'big.html', cwd: checkout, kind: 'plan' }, pub());
    assert.ok(read(artifact).length > 10 * 1024 * 1024);
  });

  it('renders Markdown to a self-contained page and keeps the source', () => {
    write('wt/docs/plans/speed.md', '# Speed\n\nMake it **fast**.\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n');
    const { artifact } = store.publishArtifact({ title: 'Speed plan', path: 'docs/plans/speed.md', cwd: checkout, kind: 'plan' }, pub());
    assert.equal(artifact.format, 'markdown');
    const html = read(artifact);
    assert.match(html, /<h1 id="speed">Speed<\/h1>/);
    assert.match(html, /<strong>fast<\/strong>/);
    assert.match(html, /<td style="text-align:right">2<\/td>/);
    assert.doesNotMatch(html, /<link|<script|https?:\/\/(?!www\.w3)/, 'no external fetches in the rendered page');
    assert.match(read(artifact, 'source.md'), /^# Speed/);
  });

  it('copies a folder with index.html and its assets, skipping dotfiles and symlinks out', () => {
    write('wt/mock/index.html', '<html><head></head><body><img src="img/a.png"></body></html>');
    write('wt/mock/img/a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    write('wt/mock/.env', 'SECRET=1');
    write('outside/secret.txt', 'no');
    fs.symlinkSync(path.join(tmp, 'outside/secret.txt'), path.join(checkout, 'mock/link.txt'));
    const { artifact } = store.publishArtifact({ title: 'Mockup', path: path.join(checkout, 'mock'), kind: 'mockup' }, pub());
    assert.equal(artifact.files, 2);
    assert.ok(store.artifactFile(artifact, 'img/a.png'));
    assert.equal(store.artifactFile(artifact, '.env'), null);
    assert.equal(store.artifactFile(artifact, 'link.txt'), null);
  });

  it('takes inline content, sniffing HTML from Markdown', () => {
    const h = store.publishArtifact({ title: 'Inline', content: '<!doctype html><p>hi</p>' }, pub()).artifact;
    assert.equal(h.format, 'html');
    const m = store.publishArtifact({ title: 'Notes', content: '# Notes\n- one' }, pub()).artifact;
    assert.equal(m.format, 'markdown');
    assert.match(read(m), /<li>one<\/li>/);
  });

  it('refuses a source outside the caller\'s roots, through symlinks too', () => {
    write('outside/report.html', '<p>x</p>');
    assert.throws(() => store.publishArtifact({ title: 'x', path: path.join(tmp, 'outside/report.html') }, pub()), /outside your checkout/);
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(checkout, 'escape'));
    assert.throws(() => store.publishArtifact({ title: 'x', path: 'escape/report.html', cwd: checkout }, pub()), (e: Error & { status?: number }) => e.status === 403);
    assert.throws(() => store.publishArtifact({ title: 'x', path: 'nope.html', cwd: checkout }, pub()), /no such file/);
    write('wt/data.json', '{}');
    assert.throws(() => store.publishArtifact({ title: 'x', path: 'data.json', cwd: checkout }, pub()), /\.html, \.htm or \.md/);
  });

  it('validates the body', () => {
    assert.throws(() => store.readPublish({ path: 'a.html' }), /title is required/);
    assert.throws(() => store.readPublish({ title: 't' }), /exactly one/);
    assert.throws(() => store.readPublish({ title: 't', path: 'a', content: 'b' }), /exactly one/);
    assert.throws(() => store.readPublish({ title: 't', content: 'b', kind: 'virus' }), /kind is one of/);
    assert.deepEqual(store.readPublish({ title: ' T ', content: 'x', kind: 'dashboard' }), { title: 'T', content: 'x', kind: 'dashboard' });
  });

  it('republishes in place for its owner (and the Workspace agent), not for another Project', () => {
    const first = store.publishArtifact({ title: 'v1', content: '<p>one</p>' }, pub()).artifact;
    const second = store.publishArtifact({ title: 'v2', content: '<p>two</p>', id: first.id }, pub());
    assert.equal(second.replaced, true);
    assert.equal(second.artifact.id, first.id);
    assert.equal(second.artifact.version, 2);
    assert.equal(second.artifact.createdAt, first.createdAt);
    assert.match(read(second.artifact), /two/);
    assert.throws(() => store.publishArtifact({ title: 'x', content: 'y', id: first.id }, pub({ orchestratorId: 'w1:t9' })), /belongs to/);
    assert.throws(() => store.publishArtifact({ title: 'x', content: 'y', id: first.id }, pub({ workspaceId: 'w2' })), /no artifact/);
    const byWs = store.publishArtifact({ title: 'v3', content: 'z', id: first.id }, pub({ orchestratorId: null, isWorkspaceAgent: true }));
    assert.equal(byWs.artifact.orchestratorId, 'w1:t2', 'ownership stays with the Project');
  });

  it('lists per Workspace and per Project, newest first', () => {
    store.publishArtifact({ title: 'other ws', content: 'x' }, pub({ workspaceId: 'w2' }));
    const all = store.listArtifacts('w1');
    assert.ok(all.length >= 5);
    assert.ok(all.every((a) => a.workspaceId === 'w1'));
    assert.ok(all.every((a, i) => i === 0 || all[i - 1]!.updatedAt >= a.updatedAt));
    assert.equal(store.listArtifacts('w2').length, 1);
    assert.equal(store.listArtifacts('w1', { orchestratorId: 'w1:t9' }).length, 0);
  });

  it('never resolves a file outside the artifact folder', () => {
    const a = store.listArtifacts('w1')[0]!;
    for (const bad of ['../x', '../../shephrd.db', 'a/../../x', '.hidden', 'a\\b', '/etc/passwd']) {
      if (bad.startsWith('/')) assert.equal(store.artifactFile(a, bad.slice(1)), null, bad);
      else assert.equal(store.artifactFile(a, bad), null, bad);
    }
    assert.ok(store.artifactFile(a, ''));
    assert.equal(store.getArtifact('../../etc'), null);
  });
});

describe('the example artifacts', () => {
  const repo = path.resolve(import.meta.dirname, '../../..');
  const ex = pub({ roots: [repo], orchestratorId: null, isWorkspaceAgent: true, ownerName: 'Workspace agent' });

  it('renders docs/plans/speed.md into a readable page', () => {
    const { artifact } = store.publishArtifact({ title: 'Plan: make Shephrd faster', path: 'docs/plans/speed.md', cwd: repo, kind: 'plan' }, ex);
    const html = read(artifact);
    assert.match(html, /<h1 id="plan-make-shephrd-faster">Plan: make Shephrd faster<\/h1>/);
    assert.ok((html.match(/<table>/g) ?? []).length >= 2, 'its tables become tables');
    assert.match(html, /<strong>Goal\.<\/strong>/);
    assert.doesNotMatch(html, /^\|.*\|$/m, 'no pipe-table source left over');
    assert.doesNotMatch(html, /<script|<link|src="https?:/, 'nothing to fetch');
  });

  it('publishes the HTML report as-is, with nothing external to load', () => {
    const { artifact } = store.publishArtifact({ title: 'Report', path: 'docs/artifacts/examples/speed-report.html', cwd: repo }, ex);
    const html = read(artifact);
    assert.equal(artifact.format, 'html');
    assert.match(html, /<svg id="chart"/);
    assert.doesNotMatch(html, /(src|href)="(https?:)?\/\//, 'no network references');
  });
});

describe('markdown', () => {
  it('escapes raw HTML and drops unsafe URLs', () => {
    const out = md.renderMarkdown('<script>alert(1)</script>\n\n[x](javascript:alert(1)) [y](https://e.com) ![i](data:image/png;base64,AA) ![j](http://e.com/a.png)');
    assert.doesNotMatch(out, /<script/);
    assert.match(out, /&lt;script&gt;/);
    assert.doesNotMatch(out, /href="javascript:/);
    assert.match(out, /<a href="https:\/\/e.com">y<\/a>/);
    assert.match(out, /<img alt="i" src="data:image\/png;base64,AA">/);
  });

  it('renders lists, tasks, code and quotes', () => {
    const out = md.renderMarkdown('- a\n  - b\n- [x] done\n\n1. one\n2. two\n\n```ts\nconst x = 1 < 2;\n```\n\n> quoted\n\n---');
    assert.match(out, /<ul><li>a<ul><li>b<\/li><\/ul><\/li>/);
    assert.match(out, /<li class="task"><input type="checkbox" disabled checked> done<\/li>/);
    assert.match(out, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
    assert.match(out, /<pre><code class="language-ts">const x = 1 &lt; 2;<\/code><\/pre>/);
    assert.match(out, /<blockquote><p>quoted<\/p><\/blockquote>/);
    assert.match(out, /<hr>/);
  });
});

// ---- HTTP --------------------------------------------------------------------------------------

type Reply = { status: number; text: string; headers: http.IncomingHttpHeaders };
function request(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...opts.headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('routes', () => {
  const events: ServerEvent[] = [];
  const projectTab = { id: 'w1:t2', name: 'Speed plan', level: 'project', agents: [{ paneId: 'w1:p2' }], spawned: [], session: { path: checkout } };
  const wsTab = { id: 'w1:t1', name: 'Workspace agent', level: 'workspace', agents: [{ paneId: 'w1:p1' }], spawned: [], session: null };
  const otherTab = { id: 'w2:t5', name: 'Other', level: 'project', agents: [{ paneId: 'w2:p5' }], spawned: [], session: null };
  const workspaces = [
    { id: 'w1', root: path.join(tmp, 'root'), orchestrators: [wsTab, projectTab] },
    { id: 'w2', root: path.join(tmp, 'root2'), orchestrators: [otherTab] },
  ];
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces },
    herdrAgent: (pane: string) => (pane === 'w1:p2' ? { cwd: checkout } : undefined),
    orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
    workspaceOf: (o: { id: string }) => workspaces.find((w) => w.orchestrators.some((x) => x.id === o.id)),
  });
  fleet.on('event', (e: ServerEvent) => events.push(e));
  let server: http.Server;
  let port = 0;

  before(async () => {
    const app = express();
    app.use('/api/mcp/artifacts', express.json({ limit: '26mb' }));
    app.use('/api', artifactRouter(fleet as never));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  const mcp = (pane: string, body?: unknown) =>
    request(port, body === undefined ? 'GET' : 'POST', '/api/mcp/artifacts', { headers: { 'x-shephrd-pane': pane }, body });

  it('publishes through MCP, scoped by the pane, and announces it', async () => {
    write('wt/plain.html', '<html><head><title>x</title><script>1</script></head><body>hi</body></html>');
    const r = await mcp('w1:p2', { title: 'Plain', path: 'plain.html', kind: 'report', cwd: '/somewhere/else' });
    assert.equal(r.status, 200, r.text);
    const out = JSON.parse(r.text);
    assert.match(out.id, /^art-/);
    assert.match(out.note, /chip/);
    const ev = events.at(-1)!;
    assert.equal(ev.type, 'artifact');
    assert.equal(ev.type === 'artifact' && ev.artifact.orchestratorId, 'w1:t2');
    assert.equal(ev.type === 'artifact' && ev.artifact.ownerName, 'Speed plan');

    // The relative path resolved against herdr's cwd for the pane would also be fine; a claimed cwd outside the roots isn't.
    const ws = await mcp('w1:p1', { title: 'WS', content: '# hi' });
    assert.equal(JSON.parse(ws.text).owner, 'Workspace agent');
    assert.equal((await mcp('w9:p9', { title: 'x', content: 'y' })).status, 403);
    assert.equal((await request(port, 'POST', '/api/mcp/artifacts', { body: { title: 'x', content: 'y' } })).status, 400);
    const big = await mcp('w1:p2', { title: 'x', path: path.join(tmp, 'outside/report.html') });
    assert.equal(big.status, 403);

    const mine = JSON.parse((await mcp('w1:p2')).text) as { owner: string }[];
    assert.ok(mine.length && mine.every((a) => a.owner === 'Speed plan'), 'a Project agent lists its own');
    const all = JSON.parse((await mcp('w1:p1')).text) as { owner: string }[];
    assert.ok(all.some((a) => a.owner === 'Workspace agent') && all.some((a) => a.owner === 'Speed plan'));
    assert.ok(JSON.parse((await mcp('w2:p5')).text).length <= 1, 'another Workspace sees none of w1');
  });

  it('a Project agent lists the whole Workspace with scope=workspace, and reads any artifact of its Workspace as text', async () => {
    const md = await mcp('w1:p1', { title: 'Plan for cloud', content: '# Plan\n\nDo the thing.' });
    const id = JSON.parse(md.text).id as string;
    const get = (pane: string, p: string) => request(port, 'GET', p, { headers: { 'x-shephrd-pane': pane } });
    // Not in the Project's own list (the Workspace agent published it), but in the Workspace-wide one.
    const own = JSON.parse((await get('w1:p2', '/api/mcp/artifacts')).text) as { id: string }[];
    assert.ok(!own.some((a) => a.id === id));
    const wide = JSON.parse((await get('w1:p2', '/api/mcp/artifacts?scope=workspace')).text) as { id: string }[];
    assert.ok(wide.some((a) => a.id === id));
    // Read: the Markdown source, not the rendered page.
    const read = await get('w1:p2', `/api/mcp/artifacts/${id}`);
    assert.equal(read.status, 200, read.text);
    const out = JSON.parse(read.text);
    assert.equal(out.id, id);
    assert.equal(out.file, 'source.md');
    assert.equal(out.text, '# Plan\n\nDo the thing.');
    assert.equal(out.truncated, false);
    // The rendered page is reachable by name; a file that isn't text, a dotfile and traversal are not.
    assert.equal(JSON.parse((await get('w1:p2', `/api/mcp/artifacts/${id}?file=index.html`)).text).file, 'index.html');
    for (const f of ['..%2F..%2Fetc%2Fpasswd', '.hidden', 'nope.md']) assert.equal((await get('w1:p2', `/api/mcp/artifacts/${id}?file=${f}`)).status, 404, f);
    // Another Workspace's agent, an unknown pane and an unknown id get nothing.
    assert.equal((await get('w2:p5', `/api/mcp/artifacts/${id}`)).status, 404);
    assert.equal((await get('w9:p9', `/api/mcp/artifacts/${id}`)).status, 403);
    assert.equal((await get('w1:p2', '/api/mcp/artifacts/art-000000000000')).status, 404);
  });

  it('lists by Workspace (required) and Project', async () => {
    assert.equal((await request(port, 'GET', '/api/artifacts')).status, 400);
    assert.equal((await request(port, 'GET', '/api/artifacts?workspace=nope')).status, 404);
    const list = JSON.parse((await request(port, 'GET', '/api/artifacts?workspace=w1')).text) as Artifact[];
    assert.ok(list.length > 0 && list.every((a) => a.workspaceId === 'w1'));
    const own = JSON.parse((await request(port, 'GET', '/api/artifacts?workspace=w1&orchestrator=w1:t2')).text) as Artifact[];
    assert.ok(own.every((a) => a.orchestratorId === 'w1:t2'));
  });

  it('serves pages with the strict CSP, the meta policy first in <head>, and no cookies', async () => {
    const a = store.listArtifacts('w1').find((x) => x.title === 'Plain')!;
    const r = await request(port, 'GET', `/api/artifacts/${a.id}/`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-security-policy'], ARTIFACT_CSP);
    const csp = String(r.headers['content-security-policy']);
    for (const d of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'none'", 'sandbox allow-scripts']) assert.ok(csp.includes(d), d);
    assert.doesNotMatch(csp, /allow-same-origin|https?:/, 'never same-origin, never a network host');
    assert.match(csp, /img-src 'self' data: blob:/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
    assert.equal(r.headers['set-cookie'], undefined);
    assert.match(String(r.headers['content-type']), /^text\/html/);
    assert.match(r.text, /^<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*"><title>/);

    const bare = await request(port, 'GET', `/api/artifacts/${a.id}`);
    assert.equal(bare.status, 301);
    assert.equal(bare.headers.location, `${a.id}/`);
    assert.equal((await request(port, 'GET', `/api/artifacts/${a.id}/index.html`)).status, 200);
    const missing = await request(port, 'GET', `/api/artifacts/${a.id}/nope.js`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['content-security-policy'], ARTIFACT_CSP);
    assert.equal((await request(port, 'GET', '/api/artifacts/art-000000000000/')).status, 404);
    assert.equal((await request(port, 'GET', `/api/artifacts/${a.id}/%2e%2e/%2e%2e/shephrd.db`)).status, 404);
  });

  it('serves a folder artifact\'s assets with their types', async () => {
    const a = store.listArtifacts('w1').find((x) => x.title === 'Mockup')!;
    const r = await request(port, 'GET', `/api/artifacts/${a.id}/img/a.png`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'image/png');
    assert.equal(r.headers['content-security-policy'], ARTIFACT_CSP);
  });

  it('puts the meta policy before any script, with or without a head', () => {
    assert.match(withMetaCsp('<!doctype html><script>x</script>'), /^<!doctype html><meta http-equiv/);
    assert.match(withMetaCsp('<p>hi</p>'), /^<meta http-equiv/);
    assert.match(withMetaCsp('<HTML><HEAD lang="en"><script>'), /^<HTML><HEAD lang="en"><meta http-equiv/);
  });
});
