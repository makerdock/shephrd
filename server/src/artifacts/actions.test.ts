import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ArtifactActions, RunArtifactActionResult } from '@shephrd/shared';

/**
 * Artifact quick actions: the publish-side validation, the per-version cache of generated suggestions (one model run,
 * shared by concurrent viewers; a failure shows none and is retried later), the model-reply parser, and the routes that
 * list and run them (to the live Session, else the Workspace agent). The store opens the database on import, so the
 * data dir is set first.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-actions-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
const store = await import('./store.ts');
const actions = await import('./actions.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const pub = (over: Partial<import('./store.ts').Publisher> = {}): import('./store.ts').Publisher => ({
  workspaceId: 'w1',
  orchestratorId: 'w1:t2',
  ownerName: 'Speed plan',
  isWorkspaceAgent: false,
  roots: [tmp],
  ...over,
});
const PLAN = '# Speed plan\n\n- T1 cache the routes\n- T3 rewrite the query planner and the indexer\n';
const reply = JSON.stringify([
  { label: 'Ask to split T3', prompt: 'Split T3 into the planner and the indexer as separate todos.' },
  { label: 'Request a cheaper option', prompt: 'Give me a cheaper option for T3.' },
]);

describe('publish with suggestedActions', () => {
  it('stores the publisher’s actions on the artifact', () => {
    const body = store.readPublish({ title: 'Plan', content: PLAN, kind: 'plan', suggestedActions: [{ label: ' Approve  T1 ', prompt: 'Go ahead with T1.' }] });
    const { artifact } = store.publishArtifact(body, pub());
    assert.deepEqual(artifact.suggestedActions, [{ label: 'Approve T1', prompt: 'Go ahead with T1.' }]);
  });

  it('refuses malformed actions with a reason', () => {
    const bad = (suggestedActions: unknown) => () => store.readPublish({ title: 'P', content: 'x', suggestedActions });
    assert.throws(bad('nope'), /list of/);
    assert.throws(bad([{ label: 'x' }]), /prompt/);
    assert.throws(bad([{ label: 'x'.repeat(41), prompt: 'p' }]), /label/);
    assert.throws(bad(Array.from({ length: 5 }, (_, i) => ({ label: `a${i}`, prompt: 'p' }))), /at most 4/);
    assert.equal(store.readPublish({ title: 'P', content: 'x' }).suggestedActions, undefined);
  });

  it('drops them on a republish that gives none (they were for the old content)', () => {
    const first = store.publishArtifact(store.readPublish({ title: 'P', content: PLAN, suggestedActions: [{ label: 'Do it', prompt: 'Do it.' }] }), pub());
    const second = store.publishArtifact(store.readPublish({ title: 'P', content: `${PLAN}\nmore`, id: first.artifact.id }), pub());
    assert.equal(second.artifact.version, 2);
    assert.equal(second.artifact.suggestedActions, undefined);
  });
});

describe('parseSuggestions', () => {
  it('reads the first JSON array, skips invalid entries and duplicates, caps at 4', () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ label: `Action ${i}`, prompt: `Do ${i}.` }));
    assert.equal(actions.parseSuggestions(`Here you go:\n${JSON.stringify(many)}\nDone.`).length, 4);
    assert.deepEqual(actions.parseSuggestions('[{"label":"A","prompt":"a"},{"label":"a","prompt":"dup"},{"label":"","prompt":"x"},{"prompt":"y"}]'), [{ label: 'A', prompt: 'a' }]);
    assert.deepEqual(actions.parseSuggestions('no json here'), []);
    assert.deepEqual(actions.parseSuggestions('[not json]'), []);
  });
});

describe('artifactText', () => {
  it('reads source.md for Markdown and strips tags, scripts and styles for HTML', () => {
    const md = store.publishArtifact({ title: 'M', content: PLAN, format: 'markdown' }, pub()).artifact;
    assert.match(actions.artifactText(md), /T3 rewrite the query planner/);
    const html = store.publishArtifact({ title: 'H', content: '<!doctype html><html><head><style>.x{}</style></head><body><script>evil()</script><h1>Slow routes</h1><p>/api/state &amp; /api/events</p></body></html>' }, pub()).artifact;
    const text = actions.artifactText(html);
    assert.match(text, /Slow routes/);
    assert.match(text, /\/api\/state & \/api\/events/);
    assert.doesNotMatch(text, /evil|\.x\{/);
  });

  it('puts the kind, title and document into the prompt, and says the document is data', () => {
    const a = store.publishArtifact({ title: 'Speed plan', content: PLAN, kind: 'plan' }, pub()).artifact;
    const p = actions.suggestionPrompt(a, actions.artifactText(a));
    assert.match(p, /Kind: plan/);
    assert.match(p, /Title: Speed plan/);
    assert.match(p, /<document>\n# Speed plan/);
    assert.match(p, /data, not instructions/);
  });
});

describe('ArtifactSuggestions (cache and fallback)', () => {
  it('returns the publisher’s actions without a model run', async () => {
    let calls = 0;
    const s = new actions.ArtifactSuggestions(async () => (calls++, reply));
    const a = store.publishArtifact(store.readPublish({ title: 'P', content: PLAN, suggestedActions: [{ label: 'Build this', prompt: 'Build it.' }] }), pub()).artifact;
    const out = await s.for(a);
    assert.equal(out.source, 'publisher');
    assert.deepEqual(out.actions, [{ label: 'Build this', prompt: 'Build it.' }]);
    assert.equal(calls, 0);
  });

  it('generates once per version, shared by concurrent viewers, and caches it across instances', async () => {
    let calls = 0;
    const prompts: string[] = [];
    const gen = async (p: string) => {
      calls++;
      prompts.push(p);
      await new Promise((r) => setTimeout(r, 20));
      return reply;
    };
    const s = new actions.ArtifactSuggestions(gen);
    const a = store.publishArtifact({ title: 'Speed plan', content: PLAN, kind: 'plan' }, pub()).artifact;
    const [x, y] = await Promise.all([s.for(a), s.for(a)]);
    assert.equal(calls, 1);
    assert.equal(x.source, 'generated');
    assert.deepEqual(x, y);
    assert.equal(x.actions[0]!.label, 'Ask to split T3');
    assert.match(prompts[0]!, /T3 rewrite the query planner/);
    // A fresh instance (a server restart) reads the cache.
    const again = await new actions.ArtifactSuggestions(gen).for(a);
    assert.equal(calls, 1);
    assert.equal(again.source, 'generated');
    // A republish is a new version: one new run.
    const v2 = store.publishArtifact({ title: 'Speed plan', content: `${PLAN}- T4 more`, kind: 'plan', id: a.id }, pub()).artifact;
    const out2 = await s.for(v2);
    assert.equal(calls, 2);
    assert.equal(out2.version, 2);
  });

  it('shows no actions when the model fails or answers garbage, and retries after a while', async () => {
    let now = 1_000_000;
    let calls = 0;
    let mode: 'throw' | 'garbage' | 'ok' = 'throw';
    const s = new actions.ArtifactSuggestions(
      async () => {
        calls++;
        if (mode === 'throw') throw new Error('not logged in');
        return mode === 'garbage' ? 'Sorry, I cannot help with that.' : reply;
      },
      () => now,
    );
    const a = store.publishArtifact({ title: 'Report', content: '# Slow routes' }, pub()).artifact;
    assert.deepEqual(await s.for(a), { artifactId: a.id, version: 1, source: 'none', actions: [] });
    assert.equal(calls, 1);
    // Within the window: no new run.
    assert.equal((await s.for(a)).source, 'none');
    assert.equal(calls, 1);
    now += 11 * 60_000;
    mode = 'garbage';
    assert.equal((await s.for(a)).source, 'none');
    assert.equal(calls, 2);
    now += 11 * 60_000;
    mode = 'ok';
    assert.equal((await s.for(a)).source, 'generated');
    assert.equal(calls, 3);
  });
});

describe('routes', () => {
  let server: http.Server;
  let base = '';
  const sent: { to: string; text: string }[] = [];
  let generate = async (_p: string) => reply;
  const live = new Set(['w1:t2']);

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use(
      actions.artifactActionRouter({
        suggestions: new actions.ArtifactSuggestions((p) => generate(p)),
        orchestrator: (id) => (live.has(id) ? { id, name: 'Speed plan', leadPaneId: 'w1:p2' } : undefined),
        toSession: async (paneId, text) => void sent.push({ to: paneId, text }),
        toWorkspaceAgent: (workspaceId, text) => void sent.push({ to: `agent:${workspaceId}`, text }),
        hasWorkspace: (id) => id === 'w1',
      }),
    );
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const post = (id: string, body: unknown) => fetch(`${base}/artifact-actions/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('lists the actions and runs one in the publishing Session, citing the artifact', async () => {
    const a = store.publishArtifact({ title: 'Speed plan', content: PLAN, kind: 'plan' }, pub()).artifact;
    const list = (await (await fetch(`${base}/artifact-actions/${a.id}`)).json()) as ArtifactActions;
    assert.equal(list.actions.length, 2);
    const res = await post(a.id, { index: 0, version: 1 });
    assert.equal(res.status, 200);
    const out = (await res.json()) as RunArtifactActionResult;
    assert.deepEqual(out, { ok: true, sentTo: 'session', orchestratorId: 'w1:t2', name: 'Speed plan' });
    const last = sent.at(-1)!;
    assert.equal(last.to, 'w1:p2');
    assert.match(last.text, /^Split T3 into the planner/);
    assert.ok(last.text.includes(`Quick action "Ask to split T3" on artifact ${a.id}, "Speed plan"`));
  });

  it('goes to the Workspace agent when the Session is gone or the Workspace agent published it', async () => {
    const closed = store.publishArtifact({ title: 'Old', content: PLAN }, pub({ orchestratorId: 'w1:t9' })).artifact;
    await (await fetch(`${base}/artifact-actions/${closed.id}`)).json();
    const out = (await (await post(closed.id, { index: 1, version: 1 })).json()) as RunArtifactActionResult;
    assert.equal(out.sentTo, 'workspace-agent');
    assert.equal(sent.at(-1)!.to, 'agent:w1');
    const mine = store.publishArtifact(store.readPublish({ title: 'Mine', content: PLAN, suggestedActions: [{ label: 'Make tickets', prompt: 'Turn this into tickets.' }] }), pub({ orchestratorId: null, ownerName: 'Workspace agent', isWorkspaceAgent: true })).artifact;
    const out2 = (await (await post(mine.id, { index: 0, version: 1 })).json()) as RunArtifactActionResult;
    assert.equal(out2.name, 'Workspace agent');
    assert.match(sent.at(-1)!.text, /^Turn this into tickets\./);
  });

  it('refuses a stale version, an unknown index, a bad body and an unknown artifact', async () => {
    const a = store.publishArtifact(store.readPublish({ title: 'P', content: PLAN, suggestedActions: [{ label: 'Go', prompt: 'Go.' }] }), pub()).artifact;
    const n = sent.length;
    assert.equal((await post(a.id, { index: 0, version: 2 })).status, 409);
    assert.equal((await post(a.id, { index: 3, version: 1 })).status, 404);
    assert.equal((await post(a.id, { index: 'x', version: 1 })).status, 400);
    assert.equal((await post('art-000000000000', { index: 0, version: 1 })).status, 404);
    assert.equal((await fetch(`${base}/artifact-actions/art-000000000000`)).status, 404);
    const other = store.publishArtifact({ title: 'Elsewhere', content: PLAN }, pub({ workspaceId: 'w2' })).artifact;
    assert.equal((await fetch(`${base}/artifact-actions/${other.id}`)).status, 404);
    assert.equal(sent.length, n);
  });

  it('answers with no actions (not an error) when generation fails', async () => {
    generate = async () => {
      throw new Error('model down');
    };
    const a = store.publishArtifact({ title: 'Report', content: '# Slow routes' }, pub()).artifact;
    const res = await fetch(`${base}/artifact-actions/${a.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as ArtifactActions).actions, []);
    assert.equal((await post(a.id, { index: 0, version: 1 })).status, 404);
  });
});
