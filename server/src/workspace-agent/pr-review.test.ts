import assert from 'node:assert/strict';
import { isHandled } from './review-triage.ts';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import type { PrSessionLink, PullRequestDetail } from '@shephrd/shared';
import type { GhRunner } from '../github/gh.ts';
import { DETAIL_TTL_MS, PrGithub, toPrFile } from '../github/pr-detail.ts';
import { PrReview, excerpt, prReviewRouter, type PrReviewDeps } from './pr-review.ts';

// ---- A stand-in for `gh` -------------------------------------------------------------------------

const HEAD = 'a'.repeat(40);
const PATCH = ['@@ -1,4 +1,5 @@', ' line one', '-old two', '+new two', '+new three', ' line four', ' line five'].join('\n');

const http = (status: number, body: unknown) => `HTTP/2.0 ${status} X\nContent-Type: application/json\n\n${typeof body === 'string' ? body : JSON.stringify(body)}`;

function graphqlData(over: Record<string, unknown> = {}) {
  return {
    data: {
      viewer: { login: 'me' },
      repository: {
        nameWithOwner: 'Acme/Widget',
        viewerPermission: 'WRITE',
        pullRequest: {
          number: 7,
          url: 'https://github.com/Acme/Widget/pull/7',
          title: 'Add widgets',
          body: 'Body text',
          state: 'OPEN',
          isDraft: false,
          isCrossRepository: false,
          author: { login: 'bot', avatarUrl: 'https://avatars.githubusercontent.com/u/1' },
          baseRefName: 'main',
          headRefName: 'feat/widgets',
          headRefOid: HEAD,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'REVIEW_REQUIRED',
          additions: 12,
          deletions: 1,
          changedFiles: 4,
          createdAt: '2026-12-01T10:00:00Z',
          updatedAt: '2026-12-02T10:00:00Z',
          mergedAt: null,
          closedAt: null,
          commits: {
            nodes: [
              {
                commit: {
                  oid: HEAD,
                  statusCheckRollup: {
                    state: 'PENDING',
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/x/1', checkSuite: { workflowRun: { workflow: { name: 'CI' } } } },
                        { __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null, checkSuite: null },
                        { __typename: 'StatusContext', context: 'vercel', state: 'PENDING', targetUrl: 'https://vercel.com/x' },
                      ],
                    },
                  },
                },
              },
            ],
          },
          reviewThreads: {
            pageInfo: { hasPreviousPage: false },
            nodes: [
              {
                id: 'PRRT_1',
                path: 'src/a.ts',
                line: 3,
                startLine: null,
                originalLine: 3,
                diffSide: 'RIGHT',
                isResolved: false,
                isOutdated: false,
                resolvedBy: null,
                viewerCanResolve: true,
                viewerCanUnresolve: false,
                viewerCanReply: true,
                comments: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'PRRC_1', databaseId: 99, author: { login: 'rev', avatarUrl: null }, body: 'Why three?', createdAt: '2026-12-02T09:00:00Z', url: 'https://github.com/c/99', diffHunk: '@@ -1,4 +1,5 @@\n line one\n-old two\n+new two\n+new three' }] },
              },
              {
                id: 'PRRT_2',
                path: 'src/gone.ts',
                line: null,
                startLine: null,
                originalLine: 10,
                diffSide: 'LEFT',
                isResolved: true,
                isOutdated: true,
                resolvedBy: { login: 'rev' },
                viewerCanResolve: false,
                viewerCanUnresolve: true,
                viewerCanReply: true,
                comments: { pageInfo: { hasNextPage: true }, nodes: [{ id: 'PRRC_2', databaseId: 100, author: null, body: 'old', createdAt: null, url: null, diffHunk: null }] },
              },
            ],
          },
          reviews: { pageInfo: { hasPreviousPage: true }, nodes: [{ id: 'PRR_1', databaseId: 5, author: { login: 'rev' }, state: 'CHANGES_REQUESTED', body: 'Fix it', submittedAt: '2026-12-02T09:01:00Z', url: 'https://github.com/r/5' }] },
          comments: { pageInfo: { hasPreviousPage: false }, nodes: [{ id: 'IC_1', databaseId: 3, author: { login: 'rev' }, body: 'Hi', createdAt: '2026-12-02T08:00:00Z', url: 'https://github.com/i/3' }] },
          ...over,
        },
      },
    },
  };
}

const FILES = [
  { filename: 'src/a.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH },
  { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0 },
  { filename: 'dist/bundle.js', status: 'modified', additions: 9000, deletions: 20 },
  { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0 },
];

interface Call {
  args: string[];
  path: string;
  method: string;
  /** The `--input` file's JSON, read while the call runs. */
  input: Record<string, unknown> | null;
}

/** A fake `gh`: GraphQL reads and the files list answer from `state`; writes answer `writes[path]` (default 201 `{}`). */
function fakeGh(opts: { files?: unknown[]; graphql?: () => unknown; writes?: Record<string, string>; diff?: string } = {}) {
  const calls: Call[] = [];
  const run: GhRunner = async (args) => {
    assert.deepEqual(args.slice(0, 4), ['api', '-i', '--hostname', 'github.com']);
    const at = args.indexOf('--');
    assert.ok(at > 0 && at === args.length - 2, 'the path comes last, after --');
    const p = args[at + 1]!;
    const mi = args.indexOf('--method');
    const method = mi > 0 ? args[mi + 1]! : 'GET';
    const ii = args.indexOf('--input');
    const input = ii > 0 ? JSON.parse(fs.readFileSync(args[ii + 1]!, 'utf8')) : null;
    calls.push({ args, path: p, method, input });
    if (method !== 'GET' && opts.writes?.[p]) return { code: 0, stdout: opts.writes[p]!, stderr: '' };
    if (method !== 'GET' && p !== 'graphql') return { code: 0, stdout: http(201, { id: 1, node_id: 'N_1', body: input?.body ?? '', user: { login: 'me' }, html_url: 'https://github.com/x', diff_hunk: '@@ -1 +1 @@\n+x', merged: true, sha: 'b'.repeat(40), message: 'merged', state: input?.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', submitted_at: '2026-12-03T00:00:00Z' }), stderr: '' };
    if (p === 'graphql') {
      if (input) return { code: 0, stdout: http(200, { data: { [String(input.query).includes('unresolve') ? 'unresolveReviewThread' : 'resolveReviewThread']: { thread: { id: input.variables && (input.variables as { id: string }).id, isResolved: !String(input.query).includes('unresolve') } } } }), stderr: '' };
      return { code: 0, stdout: http(200, opts.graphql ? opts.graphql() : graphqlData()), stderr: '' };
    }
    if (p.includes('/files?')) {
      const page = Number(/[?&]page=(\d+)/.exec(p)![1]);
      const all = opts.files ?? FILES;
      return { code: 0, stdout: http(200, all.slice((page - 1) * 100, page * 100)), stderr: '' };
    }
    if (/pulls\/\d+$/.test(p)) return { code: 0, stdout: opts.diff ?? `HTTP/2.0 200 OK\nContent-Type: text/plain\n\ndiff --git a/x b/x\r\n+token ghp_abcdefghijklmnopqrstuvwxyz0123456789\n`, stderr: '' };
    return { code: 1, stdout: http(404, { message: 'Not Found' }), stderr: '' };
  };
  return { run, calls };
}

interface Sent {
  session: [string, string][];
  reopen: [string, string][];
  reopened: [string, string][];
  agent: [string, string][];
  merged: string[];
}

function service(opts: { session?: PrSessionLink | null; gh?: ReturnType<typeof fakeGh>; now?: () => number; failSession?: boolean; reopenDelay?: Promise<void> } = {}) {
  const gh = opts.gh ?? fakeGh();
  const sent: Sent = { session: [], reopen: [], reopened: [], agent: [], merged: [] };
  const sessionCalls: [string, string, string | null][] = [];
  const deps: PrReviewDeps = {
    github: new PrGithub({ run: gh.run, now: opts.now }),
    workspaceRoot: (id) => (id === 'w1' ? '/code/widget' : id === 'w2' ? null : undefined),
    repos: async (root) => new Set(root ? ['acme/widget-old', 'acme/widget'] : []),
    session: async (ws, url, head) => {
      sessionCalls.push([ws, url, head]);
      return opts.session ?? null;
    },
    toSession: async (id, text) => {
      if (opts.failSession) throw new Error('pane gone');
      sent.session.push([id, text]);
    },
    reopen: async (closedId, text) => {
      sent.reopen.push([closedId, text]);
      await opts.reopenDelay;
      return { tabId: 't-new', paneId: 'p-new' };
    },
    toReopened: (tab, text) => void sent.reopened.push([tab.paneId, text]),
    toWorkspaceAgent: (ws, text) => void sent.agent.push([ws, text]),
    afterMerge: (url) => void sent.merged.push(url),
  };
  return { svc: new PrReview(deps), gh, sent, sessionCalls };
}

const LIVE: PrSessionLink = { orchestratorId: 't1', name: 'Widgets', requestId: 'req_1', live: true, closedId: null };
const CLOSED: PrSessionLink = { orchestratorId: null, name: 'Widgets', requestId: 'req_1', live: false, closedId: 'cs_1' };

// ---- Tests -------------------------------------------------------------------------------------

describe('PR viewer: detail', () => {
  it('maps the header, files (missing patches), checks, threads (outdated), reviews and comments', async () => {
    const { svc, sessionCalls } = service({ session: LIVE });
    const d: PullRequestDetail = await svc.detail(await svc.target('w1', '7'));
    assert.equal(d.repo, 'Acme/Widget');
    assert.equal(d.state, 'open');
    assert.equal(d.headSha, HEAD);
    assert.equal(d.mergeable, true);
    assert.equal(d.viewerCanMerge, true);
    assert.equal(d.viewer, 'me');
    assert.equal(d.createdAt, Date.parse('2026-12-01T10:00:00Z'));
    assert.equal(d.checksState, 'pending');
    assert.deepEqual(
      d.checks.map((c) => [c.name, c.workflow, c.status, c.conclusion]),
      [
        ['lint', 'CI', 'completed', 'success'],
        ['test', null, 'in_progress', null],
        ['vercel', null, 'pending', null],
      ],
    );
    const [code, png, big, moved] = d.files;
    assert.equal(code!.patch, PATCH);
    assert.deepEqual([code!.binary, code!.tooLarge], [false, false]);
    assert.deepEqual([png!.patch, png!.binary, png!.tooLarge], [null, true, false], 'no patch and no line changes: binary');
    assert.deepEqual([big!.patch, big!.binary, big!.tooLarge], [null, false, true], 'no patch but lines changed: too large');
    assert.deepEqual([moved!.previousPath, moved!.binary, moved!.tooLarge], ['src/old.ts', false, false], 'a pure rename is neither');
    const [t1, t2] = d.threads;
    assert.deepEqual([t1!.line, t1!.side, t1!.isOutdated, t1!.comments[0]!.databaseId], [3, 'RIGHT', false, 99]);
    assert.ok(t1!.diffHunk?.startsWith('@@'));
    assert.deepEqual([t2!.line, t2!.originalLine, t2!.isOutdated, t2!.isResolved, t2!.resolvedBy, t2!.commentsTruncated], [null, 10, true, true, 'rev', true]);
    assert.equal(d.reviews[0]!.state, 'CHANGES_REQUESTED');
    assert.equal(d.comments[0]!.body, 'Hi');
    assert.deepEqual(d.truncated, { files: false, threads: false, reviews: true, comments: false, checks: false });
    assert.deepEqual(d.session, LIVE);
    assert.deepEqual(sessionCalls[0], ['w1', 'https://github.com/Acme/Widget/pull/7', 'feat/widgets']);
  });

  it('reads files 100 a page until changedFiles, and flags a short list as truncated', async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ filename: `f${i}.ts`, status: 'modified', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' }));
    const gh = fakeGh({ files: many, graphql: () => graphqlData({ changedFiles: 150 }) });
    const { svc } = service({ gh });
    const d = await svc.detail(await svc.target('w1', '7'));
    assert.equal(d.files.length, 150);
    assert.equal(d.truncated.files, false);
    assert.deepEqual(gh.calls.filter((c) => c.path.includes('/files')).map((c) => c.path), ['repos/acme/widget/pulls/7/files?per_page=100&page=1', 'repos/acme/widget/pulls/7/files?per_page=100&page=2']);

    const gh2 = fakeGh({ files: many.slice(0, 20), graphql: () => graphqlData({ changedFiles: 25 }) });
    const d2 = await service({ gh: gh2 }).svc.detail(await svc.target('w1', '7'));
    assert.equal(d2.truncated.files, true);
  });

  it('a pure mapping: toPrFile keeps an empty patch as none', () => {
    assert.equal(toPrFile({ filename: 'x', status: 'modified', additions: 1, deletions: 0, patch: '' })!.tooLarge, true);
    assert.equal(toPrFile({ status: 'added' }), null);
  });

  it('caches the detail for a short time, keeps files by head commit, and forgets the detail after a write', async () => {
    let now = 1_000_000;
    const gh = fakeGh();
    const { svc } = service({ gh, now: () => now });
    const t = await svc.target('w1', '7');
    await svc.detail(t);
    await svc.detail(t);
    const count = (what: string) => gh.calls.filter((c) => c.method === 'GET' && c.path.includes(what)).length;
    assert.equal(count('graphql'), 1, 'the second read is served from the cache');
    now += DETAIL_TTL_MS + 1;
    await svc.detail(t);
    assert.deepEqual([count('graphql'), count('/files')], [2, 1], 'past the TTL the query runs again; the same head reuses its files');
    await svc.comment(t, { body: 'hello', sendToSession: false });
    await svc.detail(t);
    assert.equal(count('graphql'), 3, 'a write forgets the cached detail');
    await svc.detail(t, true);
    assert.equal(count('graphql'), 4, 'fresh skips the cache');
  });

  it('refuses a repo outside the Workspace before asking gh, and a Workspace with no repo', async () => {
    const { svc, gh } = service();
    await assert.rejects(svc.target('w1', '7', 'evil/repo'), (e: Error & { status: number }) => e.status === 403);
    await assert.rejects(svc.target('w1', '7', '../x'), (e: Error & { status: number }) => e.status === 400);
    await assert.rejects(svc.target('w1', 'abc'), (e: Error & { status: number }) => e.status === 400);
    await assert.rejects(svc.target('w2', '7'), (e: Error & { status: number }) => e.status === 409);
    await assert.rejects(svc.target('nope', '7'), (e: Error & { status: number }) => e.status === 404);
    assert.equal(gh.calls.length, 0);
    // The renamed repo's old name is still its own; the default is the name gh resolved.
    assert.equal((await svc.target('w1', '7', 'Acme/Widget-Old')).url, 'https://github.com/Acme/Widget-Old/pull/7');
    assert.equal((await svc.target('w1', '7')).url, 'https://github.com/acme/widget/pull/7');
  });

  it('serves the raw diff, or too_large', async () => {
    const { svc } = service();
    const t = await svc.target('w1', '7');
    const out = await svc.diff(t);
    assert.equal(out.tooLarge, false);
    assert.ok(!out.tooLarge && out.diff.startsWith('diff --git a/x b/x\r\n'), 'the body as sent, CRs kept');
    const big = service({ gh: fakeGh({ diff: http(406, { message: 'Sorry, the diff exceeded the maximum number of files (300).', errors: [{ code: 'too_large' }] }) }) });
    const out2 = await big.svc.diff(t);
    assert.equal(out2.tooLarge, true);
  });
});

describe('PR viewer: writes call gh with the right arguments', () => {
  it('a conversation comment', async () => {
    const { svc, gh } = service();
    const t = await svc.target('w1', '7');
    const out = await svc.comment(t, { body: 'Looks good', sendToSession: false });
    const w = gh.calls.find((c) => c.method === 'POST')!;
    assert.equal(w.path, 'repos/acme/widget/issues/7/comments');
    assert.deepEqual(w.input, { body: 'Looks good' });
    assert.ok(!w.args.some((a) => a.startsWith('body=')), 'the body never goes as a field');
    assert.equal(out.posted.body, 'Looks good');
    assert.equal(out.delivered, null);
  });

  it('an inline comment on the head commit, a range, and a reply', async () => {
    const { svc, gh } = service();
    const t = await svc.target('w1', '7');
    await svc.inlineComment(t, { path: 'src/a.ts', line: 3, startLine: 2, side: 'RIGHT', body: 'Rename', sendToSession: false });
    const w = gh.calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls/7/comments'))!;
    assert.deepEqual(w.input, { path: 'src/a.ts', line: 3, side: 'RIGHT', start_line: 2, start_side: 'RIGHT', body: 'Rename', commit_id: HEAD });
    await svc.reply(t, '99', { body: 'Done', sendToSession: false });
    const r = gh.calls.find((c) => c.path.endsWith('/comments/99/replies'))!;
    assert.deepEqual([r.method, r.input], ['POST', { body: 'Done' }]);
    await assert.rejects(svc.inlineComment(t, { path: 'src/a.ts', line: 0, body: 'x' }), /line number/);
    await assert.rejects(svc.reply(t, '9x', { body: 'x' }), /comment id/);
  });

  it('a review with its pending comments in one call', async () => {
    const { svc, gh } = service();
    const t = await svc.target('w1', '7');
    const out = await svc.review(t, { event: 'REQUEST_CHANGES', body: 'A few things', comments: [{ path: 'src/a.ts', line: 3, body: 'one' }, { path: 'src/a.ts', line: 2, side: 'LEFT', body: 'two' }], sendToSession: false });
    const w = gh.calls.find((c) => c.path.endsWith('/pulls/7/reviews'))!;
    assert.deepEqual(w.input, {
      event: 'REQUEST_CHANGES',
      commit_id: HEAD,
      body: 'A few things',
      comments: [
        { path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'one' },
        { path: 'src/a.ts', line: 2, side: 'LEFT', body: 'two' },
      ],
    });
    assert.equal(out.posted.state, 'COMMENTED');
    // Written here: the PR-ready routine's review triage leaves it (review-triage.ts).
    assert.equal(out.posted.databaseId !== null && isHandled(out.posted.databaseId), true);
    await assert.rejects(svc.review(t, { event: 'COMMENT' }), /needs a body/);
    await assert.rejects(svc.review(t, { event: 'LGTM' }), /event must be/);
  });

  it('a thread that is not on this PR is refused before the mutation', async () => {
    const { svc, gh } = service({ session: LIVE });
    const t = await svc.target('w1', '7');
    await assert.rejects(svc.setResolved(t, 'PRRT_elsewhere', true), (e: Error & { status: number }) => e.status === 404);
    assert.ok(!gh.calls.some((c) => c.path === 'graphql' && /resolveReviewThread/.test(String(c.input?.query ?? ''))));
  });

  it('resolve and unresolve a thread (GraphQL), never delivered', async () => {
    const { svc, gh, sent } = service({ session: LIVE });
    const t = await svc.target('w1', '7');
    const a = await svc.setResolved(t, 'PRRT_1', true);
    const b = await svc.setResolved(t, 'PRRT_1', false);
    const ws = gh.calls.filter((c) => c.path === 'graphql' && c.method === 'POST');
    assert.match(String(ws[0]!.input!.query), /resolveReviewThread/);
    assert.match(String(ws[1]!.input!.query), /unresolveReviewThread/);
    assert.deepEqual(ws[0]!.input!.variables, { id: 'PRRT_1' });
    assert.deepEqual([a.posted.isResolved, b.posted.isResolved, a.delivered], [true, false, null]);
    assert.equal(sent.session.length, 0);
    await assert.rejects(svc.setResolved(t, 'bad id!', true), /thread id/);
  });

  it('merge pins the head commit, deletes the branch, and refreshes the PR status', async () => {
    const { svc, gh, sent } = service({ session: LIVE });
    const t = await svc.target('w1', '7');
    const out = await svc.merge(t, { method: 'squash', deleteBranch: true });
    const m = gh.calls.find((c) => c.path.endsWith('/pulls/7/merge'))!;
    assert.deepEqual([m.method, m.input], ['PUT', { merge_method: 'squash', sha: HEAD }]);
    const del = gh.calls.find((c) => c.method === 'DELETE')!;
    assert.equal(del.path, 'repos/acme/widget/git/refs/heads/feat/widgets');
    assert.deepEqual([out.posted.merged, out.posted.branchDeleted, out.delivered], [true, true, null]);
    assert.deepEqual(sent.merged, ['https://github.com/Acme/Widget/pull/7']);
    assert.equal(sent.session.length, 0, 'a merge is not delivered');
    await assert.rejects(svc.merge(t, { method: 'fast-forward' }), /method must be/);
  });

  it("GitHub's refusal comes back with its status and words", async () => {
    const gh = fakeGh({ writes: { 'repos/acme/widget/pulls/7/merge': http(405, { message: 'Pull Request is not mergeable' }) } });
    const { svc } = service({ gh });
    await assert.rejects(svc.merge(await svc.target('w1', '7'), { method: 'merge' }), (e: Error & { status: number }) => e.status === 409 && /not mergeable/.test(e.message));
  });
});

describe('PR viewer: a verdict on your own PR', () => {
  const OWN = () => graphqlData({ author: { login: 'ME', avatarUrl: null } });
  const REVIEWS = 'repos/acme/widget/pulls/7/reviews';
  const refusal = http(422, { message: 'Unprocessable Entity', errors: ['Can not request changes on your own pull request'] });

  it('your own PR: request changes goes up as a comment, and still reaches the Session', async () => {
    const { svc, gh, sent } = service({ session: LIVE, gh: fakeGh({ graphql: OWN }) });
    const out = await svc.review(await svc.target('w1', '7'), { event: 'REQUEST_CHANGES', body: 'resolve conflict' });
    const w = gh.calls.filter((c) => c.path === REVIEWS);
    assert.equal(w.length, 1, 'no refused attempt first');
    assert.deepEqual([w[0]!.input!.event, w[0]!.input!.body], ['COMMENT', '**Requested changes:** resolve conflict']);
    assert.equal(out.postedAs, 'comment');
    assert.equal(out.delivered?.to, 'session');
    assert.match(sent.session[0]![1], /Requested changes\nresolve conflict/);
  });

  it('GitHub’s 422 is the fallback when the login is unknown', async () => {
    let n = 0;
    const gh = fakeGh({ writes: {} });
    const run: GhRunner = async (args, o) => {
      if (args.includes(REVIEWS) && ++n === 1) return { code: 1, stdout: refusal, stderr: '' };
      return gh.run(args, o);
    };
    const { svc, sent } = service({ session: LIVE, gh: { run, calls: gh.calls } });
    const out = await svc.review(await svc.target('w1', '7'), { event: 'REQUEST_CHANGES', body: 'resolve conflict' });
    assert.equal(out.postedAs, 'comment');
    assert.equal(n, 2, 'refused once, then retried');
    assert.deepEqual(gh.calls.filter((c) => c.path === REVIEWS).map((c) => c.input!.event), ['COMMENT']);
    assert.equal(sent.session.length, 1);
  });

  it('approving your own PR with no note is refused; with a note it is a comment', async () => {
    const { svc, gh } = service({ gh: fakeGh({ graphql: OWN }) });
    const t = await svc.target('w1', '7');
    await assert.rejects(svc.review(t, { event: 'APPROVE' }), /own pull request/);
    assert.equal(gh.calls.filter((c) => c.path === REVIEWS).length, 0);
    const out = await svc.review(t, { event: 'APPROVE', body: 'ship it', sendToSession: false });
    assert.equal(out.postedAs, 'comment');
    assert.equal(gh.calls.find((c) => c.path === REVIEWS)!.input!.body, '**Approved:** ship it');
  });

  it('someone else’s PR keeps its verdict', async () => {
    const { svc, gh } = service();
    const out = await svc.review(await svc.target('w1', '7'), { event: 'REQUEST_CHANGES', body: 'x', sendToSession: false });
    assert.equal(out.postedAs, 'review');
    assert.equal(gh.calls.find((c) => c.path === REVIEWS)!.input!.event, 'REQUEST_CHANGES');
  });

  it('any other GitHub failure: the text goes to the Session and the error says it is kept', async () => {
    const { svc, sent } = service({ session: LIVE, gh: fakeGh({ writes: { [REVIEWS]: http(500, { message: 'boom' }) } }) });
    await assert.rejects(svc.review(await svc.target('w1', '7'), { event: 'REQUEST_CHANGES', body: 'resolve conflict' }), /boom.*still sent to the Session.*kept here/);
    assert.equal(sent.session.length, 1);
    assert.match(sent.session[0]![1], /resolve conflict/);
  });

  it('GitHub fails and Send to Session is off: nothing is sent, the error still keeps the text', async () => {
    const { svc, sent } = service({ session: LIVE, gh: fakeGh({ writes: { [REVIEWS]: http(500, { message: 'boom' }) } }) });
    await assert.rejects(svc.review(await svc.target('w1', '7'), { event: 'REQUEST_CHANGES', body: 'x', sendToSession: false }), /boom.*kept here/);
    assert.equal(sent.session.length, 0);
  });
});

describe('PR viewer: delivery to the Session that owns the PR', () => {
  it('a live Session gets an inline comment with its place and the diff lines', async () => {
    const { svc, sent } = service({ session: LIVE });
    const out = await svc.inlineComment(await svc.target('w1', '7'), { path: 'src/a.ts', line: 3, body: 'Why a third line?' });
    assert.deepEqual(out.delivered, { to: 'session', orchestratorId: 't1', reopened: false, error: null });
    const [id, text] = sent.session[0]!;
    assert.equal(id, 't1');
    assert.equal(
      text,
      ['[PR review from the user on #7] https://github.com/Acme/Widget/pull/7', 'src/a.ts:3 (RIGHT)', '>  line one', '> -old two', '> +new two', '> +new three', 'Why a third line?', '', 'Address this on the PR branch, push, and reply on the thread when done.'].join('\n'),
    );
  });

  it('a review is one message with its verdict and every comment', async () => {
    const { svc, sent } = service({ session: LIVE });
    await svc.review(await svc.target('w1', '7'), { event: 'REQUEST_CHANGES', body: 'Two things', comments: [{ path: 'src/a.ts', line: 3, body: 'one' }, { path: 'src/zzz.ts', line: 9, body: 'two' }] });
    assert.equal(sent.session.length, 1);
    const text = sent.session[0]![1];
    assert.match(text, /^\[PR review from the user on #7\] .*\nRequested changes\nTwo things\n\n1\. src\/a\.ts:3 \(RIGHT\)\n> /);
    assert.match(text, /\n2\. src\/zzz\.ts:9 \(RIGHT\)\ntwo\n/);
    assert.match(text, /reply on each thread when done\.$/);
  });

  it('a reply quotes the thread it is in; a general comment says the PR', async () => {
    const { svc, sent } = service({ session: LIVE });
    const t = await svc.target('w1', '7');
    await svc.reply(t, '99', { body: 'Fair point' });
    assert.match(sent.session[0]![1], /Reply in the thread on src\/a\.ts:3 \(RIGHT\)\n> -old two\n> \+new two\n> \+new three\nrev wrote: Why three\?\nFair point\n/);
    await svc.comment(t, { body: 'Please add a test' });
    assert.match(sent.session[1]![1], /^\[PR comment from the user on #7\] https:\/\/github\.com\/Acme\/Widget\/pull\/7\nPlease add a test\n\nAddress this/);
  });

  it('a closed Session is reopened to take it', async () => {
    const { svc, sent } = service({ session: CLOSED });
    const out = await svc.comment(await svc.target('w1', '7'), { body: 'Fix the typo' });
    assert.deepEqual(out.delivered, { to: 'session', orchestratorId: 't-new', reopened: true, error: null });
    assert.equal(sent.reopen[0]![0], 'cs_1');
    assert.match(sent.reopen[0]![1], /Fix the typo/);
  });

  it('two writes close together reopen a closed Session once; the second goes to the reopened tab', async () => {
    let open!: () => void;
    const { svc, sent } = service({ session: CLOSED, reopenDelay: new Promise((r) => (open = r)) });
    const t = await svc.target('w1', '7');
    const first = svc.comment(t, { body: 'one' });
    const second = svc.comment(t, { body: 'two' });
    await new Promise((r) => setImmediate(r));
    open();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(sent.reopen.length, 1);
    // Whichever write reaches delivery first reopens it (the two race through their GitHub posts); the other is typed
    // into that tab. Never two reopens.
    const [won, lost] = a.delivered?.reopened ? [a, b] : [b, a];
    assert.deepEqual(won.delivered, { to: 'session', orchestratorId: 't-new', reopened: true, error: null });
    assert.deepEqual(lost.delivered, { to: 'session', orchestratorId: 't-new', reopened: false, error: null });
    assert.equal(sent.reopened[0]![0], 'p-new');
    assert.match(sent.reopen[0]![1] + sent.reopened[0]![1], /one[\s\S]*two|two[\s\S]*one/, 'each write is delivered once');
    // Later, while the fleet's state still names the closed record: the same tab, not a second reopen.
    await svc.comment(t, { body: 'three' });
    assert.deepEqual([sent.reopen.length, sent.reopened.length], [1, 2]);
  });

  it('a plain approval is not delivered; an approval never reopens a Session or asks the Workspace agent', async () => {
    for (const session of [LIVE, CLOSED, null]) {
      const { svc, sent } = service({ session });
      const out = await svc.review(await svc.target('w1', '7'), { event: 'APPROVE' });
      assert.equal(out.delivered, null);
      assert.deepEqual([sent.session.length, sent.reopen.length, sent.agent.length], [0, 0, 0]);
    }
    for (const session of [CLOSED, null]) {
      const { svc, sent } = service({ session });
      const out = await svc.review(await svc.target('w1', '7'), { event: 'APPROVE', body: 'LGTM' });
      assert.equal(out.delivered, null);
      assert.deepEqual([sent.reopen.length, sent.agent.length], [0, 0]);
    }
    const { svc, sent } = service({ session: LIVE });
    const out = await svc.review(await svc.target('w1', '7'), { event: 'APPROVE', body: 'Nice, maybe rename foo' });
    assert.equal(out.delivered?.to, 'session');
    assert.match(sent.session[0]![1], /\nApproved\nThe user approved with this note: Nice, maybe rename foo\n\nThe user approved this PR\. Nothing blocks it/);
    assert.doesNotMatch(sent.session[0]![1], /Address this/);
  });

  it('with no Session, the Workspace agent is asked to start one', async () => {
    const { svc, sent } = service({ session: null });
    const out = await svc.comment(await svc.target('w1', '7'), { body: 'Fix the typo' });
    assert.deepEqual(out.delivered, { to: 'workspace-agent', orchestratorId: null, reopened: false, error: null });
    assert.equal(sent.agent[0]![0], 'w1');
    assert.match(sent.agent[0]![1], /^No Session owns https:\/\/github\.com\/Acme\/Widget\/pull\/7\. Start a Session on its branch feat\/widgets/);
    assert.match(sent.agent[0]![1], /Fix the typo/);
  });

  it('sendToSession: false posts only', async () => {
    const { svc, sent, gh } = service({ session: LIVE });
    const out = await svc.review(await svc.target('w1', '7'), { event: 'APPROVE', sendToSession: false });
    assert.equal(out.delivered, null);
    assert.deepEqual([sent.session.length, sent.reopen.length, sent.agent.length], [0, 0, 0]);
    assert.ok(gh.calls.some((c) => c.path.endsWith('/reviews')));
  });

  it('a failed delivery is reported, and the GitHub write stands', async () => {
    const { svc } = service({ session: LIVE, failSession: true });
    const out = await svc.comment(await svc.target('w1', '7'), { body: 'x' });
    assert.equal(out.posted.body, 'x');
    assert.equal(out.delivered!.to, null);
    assert.match(out.delivered!.error!, /Posted on GitHub, but couldn’t send it to “Widgets”: pane gone/);
  });
});

describe('PR viewer: excerpt', () => {
  it('quotes the lines up to a new-side or old-side line, or a range', () => {
    assert.equal(excerpt(PATCH, 4, 'RIGHT'), ['> -old two', '> +new two', '> +new three', '>  line four'].join('\n'));
    assert.equal(excerpt(PATCH, 2, 'LEFT'), ['>  line one', '> -old two'].join('\n'));
    assert.equal(excerpt(PATCH, 3, 'RIGHT', 2), ['> +new two', '> +new three'].join('\n'));
    assert.equal(excerpt(PATCH, 40, 'RIGHT'), null);
    assert.equal(excerpt(null, 1), null);
  });
});

describe('PR viewer: routes', () => {
  it('serves the detail, refuses another repo, posts a comment, and the diff as text', async () => {
    const { svc, sent } = service({ session: LIVE });
    const app = express();
    app.use(express.json());
    app.use(prReviewRouter(svc));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/workspaces/w1/pull-requests/7`;
    try {
      const d = (await (await fetch(base)).json()) as PullRequestDetail;
      assert.equal(d.number, 7);
      assert.equal(d.session?.orchestratorId, 't1');
      assert.equal((await fetch(`${base}?repo=evil/repo`)).status, 403);
      const res = await fetch(`${base}/comments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: 'From the route' }) });
      const out = (await res.json()) as { posted: { body: string }; delivered: { to: string } };
      assert.deepEqual([res.status, out.posted.body, out.delivered.to], [200, 'From the route', 'session']);
      assert.equal(sent.session.length, 1);
      assert.equal((await fetch(`${base}/comments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400);
      const diff = await fetch(`${base}/diff`);
      assert.match(diff.headers.get('content-type') ?? '', /text\/x-diff/);
      const body = await diff.text();
      assert.ok(body.startsWith('diff --git'));
      assert.ok(!body.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), 'the text diff is redacted like JSON bodies are');
    } finally {
      server.close();
    }
  });
});
