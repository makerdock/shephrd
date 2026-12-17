import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ChannelContent, ChatMessage, ClosedSession, Orchestrator } from '@shephrd/shared';

// Regression: tapping a todo opened a Session page with no chat (the iPhone had no route to a Session's chat, and a
// closed Session's transcript had no route at all). These are the routes the todo list's Session page reads and sends on.

// A throwaway shephrd.db: the stores open it on import.
process.env.SHEPHRD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-session-chat-'));
const { config } = await import('../config.ts');
const { recordClosed } = await import('../workspace-agent/archive.ts');
const { sessionChatRouter } = await import('./session-chat.ts');

const msg = (id: string, role: ChatMessage['role'], text: string, ts: number): ChatMessage => ({ id, role, text, ts }) as ChatMessage;
const live: ChatMessage[] = Array.from({ length: 5 }, (_, i) => msg(`m${i}`, i % 2 ? 'assistant' : 'user', `line ${i}`, 1000 + i));

const tab = (id: string, level: Orchestrator['level']) => ({ id, level, workspaceId: 'w1', leadPaneId: `${id}:lead` }) as unknown as Orchestrator;

/** Just what the router reads from the fleet: its tabs and a pane's content. */
const fleet = {
  orchestrators: () => [tab('w1:session', 'project'), tab('w1:wsagent', 'workspace')],
  content: async (paneId: string): Promise<ChannelContent | null> =>
    paneId === 'w1:session:lead' ? { mode: 'transcript', sessionId: 's1', messages: live } : null,
  emit: () => true,
};

async function get(port: number, p: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`http://127.0.0.1:${port}/api${p}`);
  return { status: r.status, body: await r.json() };
}

async function post(port: number, p: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

describe('Session chat routes', () => {
  let server: http.Server;
  let port = 0;
  const prevProjects = config.claudeProjectsDir;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', sessionChatRouter(fleet as never));
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.close();
    (config as { claudeProjectsDir: string }).claudeProjectsDir = prevProjects;
  });

  it("reads a live Session's Lead chat with its pane id, paged like /agents/:paneId/content", async () => {
    const whole = await get(port, '/sessions/w1:session/chat');
    assert.equal(whole.status, 200);
    assert.equal(whole.body.paneId, 'w1:session:lead', 'the pane whose `messages` events keep it live');
    assert.equal(whole.body.mode, 'transcript');
    assert.equal(whole.body.messages.length, 5);

    const page = await get(port, '/sessions/w1:session/chat?limit=2');
    assert.deepEqual(page.body.messages.map((m: ChatMessage) => m.id), ['m3', 'm4'], 'opens at the newest page');
    assert.deepEqual(page.body.page, { cursor: 'm3', hasMore: true });
  });

  it("never serves the Workspace agent's tab or an unknown one", async () => {
    assert.equal((await get(port, '/sessions/w1:wsagent/chat')).status, 404);
    assert.equal((await get(port, '/sessions/nope/chat')).status, 404);
    assert.equal((await post(port, '/sessions/w1:wsagent/messages', { text: 'hi' })).status, 404);
    assert.equal((await post(port, '/sessions/nope/messages', { text: 'hi' })).status, 404);
  });

  it('refuses an empty message before looking anything up', async () => {
    assert.equal((await post(port, '/sessions/w1:session/messages', { text: '   ' })).status, 400);
    assert.equal((await post(port, '/sessions/w1:session/messages', {})).status, 400);
  });

  // The agent (or herdr) is down while the Session restarts or respawns: the send fails, says why on the server, and a
  // Retry under the same clientId must try again for real, not be answered as a duplicate of a message that never arrived.
  it('a send while the agent is down fails, is logged with its reason, and its Retry sends again (not a duplicate)', async () => {
    const { installConsoleCapture, read, resetRing } = await import('../devlog/ring.ts');
    installConsoleCapture();
    resetRing();
    const body = { text: 'my private words', clientId: 'c-respawn-1' };
    const first = await post(port, '/sessions/w1:session/messages', body);
    assert.ok(first.status >= 500, `answered ${first.status}`);
    const retry = await post(port, '/sessions/w1:session/messages', body);
    assert.ok(retry.status >= 500 && retry.body.duplicate !== true, 'the failed claim was given back');
    const lines = read().entries.map((e) => e.text);
    assert.ok(lines.some((l) => l.startsWith('[chat-send] session w1:session failed')), lines.join('\n'));
    assert.ok(!lines.some((l) => l.includes('private words')), 'never the message');
  });

  it("takes only its own Workspace's uploads as attachments (uploads.ts)", async () => {
    const { storeUpload } = await import('../uploads/uploads.ts');
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ffa65a2b0000000049454e44ae426082', 'hex');
    const other = await storeUpload('w2', png, 'image/png');
    const r = await post(port, '/sessions/w1:session/messages', { text: 'look', attachments: [other.path] });
    assert.equal(r.status, 400, 'another Workspace\'s upload');
    assert.equal((await post(port, '/sessions/w1:session/messages', { attachments: ['/etc/hosts'] })).status, 400);
    assert.equal((await post(port, '/sessions/w1:session/messages', { text: 'x', attachments: 'nope' })).status, 400);
  });

  it("canvasChips: another Workspace's canvas is a 404, a malformed chip a 400, its own canvas resolves before the send", async () => {
    const { createCanvas } = await import('../canvases/store.ts');
    const node = { id: 'a', type: 'RECT' as const, name: 'a', x: 0, y: 0, w: 10, h: 10, parentId: null, props: {} };
    const mine = createCanvas('w1', { name: 'Mine', scene: { schemaVersion: 1, nodes: [node] } });
    const theirs = createCanvas('w2', { name: 'Theirs', scene: { schemaVersion: 1, nodes: [node] } });
    const send = (canvasChips: unknown) => post(port, '/sessions/w1:session/messages', { text: 'see', canvasChips });
    assert.equal((await send([{ canvasId: theirs.id, version: 1, nodeIds: [] }])).status, 404);
    assert.equal((await send([{ canvasId: mine.id, version: 1, nodeIds: ['zzz'] }])).status, 404);
    assert.equal((await send([{ canvasId: 'x', version: 1 }])).status, 400);
    assert.equal((await send('nope')).status, 400);
    const ok = await send([{ canvasId: mine.id, version: 1, nodeIds: ['a'] }]);
    assert.ok(ok.status >= 500 || ok.status === 200, `resolved and reached the send step (${ok.status})`);
    assert.equal((await post(port, '/sessions/w1:session/messages', { canvasChips: [{ canvasId: theirs.id, version: 1 }] })).status, 404, 'a chip alone is a message, and is still scoped');
  });

  it("reads a closed Session's transcript after its tab and worktree are gone", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-closed-projects-'));
    (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
    const cwd = '/Users/me/.shephrd/worktrees/app/fix-gone';
    const sessionId = randomUUID();
    const proj = path.join(dir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj);
    const line = (uuid: string, role: 'user' | 'assistant', text: string) =>
      `${JSON.stringify({
        type: role,
        uuid,
        timestamp: new Date().toISOString(),
        entrypoint: 'cli',
        cwd,
        message: role === 'user' ? { role, content: text } : { id: `msg-${uuid}`, role, content: [{ type: 'text', text }] },
      })}\n`;
    fs.writeFileSync(path.join(proj, `${sessionId}.jsonl`), line('u1', 'user', 'fix the bug') + line('a1', 'assistant', 'Opened PR #9.'));

    const base: Omit<ClosedSession, 'id' | 'closedAt'> = {
      workspaceId: 'w1', name: 'fix gone', orchestratorId: 'w1:gone', agentKind: 'claude', agentSessionId: sessionId, cwd,
      branch: 'fix/gone', isWorktree: true, worktreeKept: false, kept: [], requestId: null, kind: 'bug', prs: [], reason: 'PR merged', auto: true,
    };
    const id = recordClosed(base);
    const r = await get(port, `/closed-sessions/${id}/content`);
    assert.equal(r.status, 200);
    assert.equal(r.body.mode, 'transcript');
    assert.deepEqual(r.body.messages.map((m: ChatMessage) => m.text), ['fix the bug', 'Opened PR #9.']);

    const one = await get(port, `/closed-sessions/${id}`);
    assert.equal(one.status, 200);
    assert.deepEqual([one.body.id, one.body.workspaceId, one.body.orchestratorId], [id, 'w1', 'w1:gone']);
    assert.equal((await get(port, '/closed-sessions/cs_unknown')).status, 404);

    const noSession = recordClosed({ ...base, orchestratorId: 'w1:nosession', agentSessionId: null });
    assert.equal((await get(port, `/closed-sessions/${noSession}/content`)).status, 404);
    assert.equal((await get(port, '/closed-sessions/cs_unknown/content')).status, 404);
  });

  it('GET /session-records names live-recorded, closed, legacy and unknown ids', async () => {
    const { recordOpened, recordClosedAs } = await import('../store/session-records.ts');
    recordOpened({ id: 'w1:t64', workspaceId: 'w1', title: 'Image viewer: caption, Esc, tap-out', branch: 'feat/iv', requestId: null });
    recordClosedAs({ id: 'w1:t64', workspaceId: 'w1', title: 'x', branch: null, requestId: null, closedId: 'cs_iv', closedAt: 7, prs: [] });
    // Closed before records existed: only its closed-session row.
    const legacy = recordClosed({ workspaceId: 'w1', name: 'Draft persistence across restarts', orchestratorId: 'w1:t5', agentKind: 'claude', agentSessionId: null, cwd: '/x', branch: 'feat/dp', isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: 'feature', prs: [{ url: 'https://github.com/o/r/pull/3', number: 3, state: 'merged' }], reason: 'merged', auto: true });
    const r = await get(port, `/session-records?ids=${encodeURIComponent(`w1:t64,cs_iv,w1:t5,${legacy},w1:t999`)}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.records['w1:t64'].shortName, 'Image viewer');
    assert.equal(r.body.records['cs_iv'].closedAt, 7);
    assert.equal(r.body.records['w1:t5'].shortName, 'Draft persistence across restarts'.split(' ').slice(0, 3).join(' '));
    assert.equal(r.body.records['w1:t5'].prs[0].number, 3);
    assert.equal(r.body.records[legacy].id, 'w1:t5');
    assert.equal(r.body.records['w1:t999'], undefined);
  });
});
