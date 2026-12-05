import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// Exercise the real startup poll against a private socket, never the user's herdr.
const dir = fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shr-start-'));
process.env.HERDR_SOCKET_PATH = path.join(dir, 'herdr.sock');
const { startAgent } = await import('./client.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

type Agent = { agent?: string; agent_status: string; interactive_ready?: boolean };

async function withAgent(states: Agent[], run: (calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  let poll = 0;
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        calls.push(req.method);
        const result = req.method === 'agent.get' ? { agent: states[Math.min(poll++, states.length - 1)] } : {};
        socket.write(JSON.stringify({ id: req.id, result }) + '\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(process.env.HERDR_SOCKET_PATH, resolve));
  try {
    await run(calls);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

for (const kind of ['codex', 'devin']) {
  test(`${kind} working on its launch prompt has started even without interactive_ready`, async () => {
    await withAgent([{ agent: kind, agent_status: 'working' }], async (calls) => {
      // The old predicate times out here, triggering spawnSession's tab/worktree cleanup in production.
      await startAgent('wTest:p1', kind, kind, 50, ['launch prompt']);
      assert.deepEqual(calls, ['pane.report_metadata', 'agent.start', 'agent.get']);
    });
  });
}

test('working with interactive_ready explicitly false also counts as started', async () => {
  await withAgent([{ agent: 'codex', agent_status: 'working', interactive_ready: false }], async () => {
    await startAgent('wTest:p1', 'codex', 'codex', 50);
  });
});

test('an idle shell or a different working harness cannot satisfy startup', async () => {
  for (const state of [{ agent_status: 'idle', interactive_ready: true }, { agent: 'devin', agent_status: 'working' }]) {
    await withAgent([state], async () => {
      await assert.rejects(startAgent('wTest:p1', 'codex', 'codex', 50), /didn't become ready/);
    });
  }
});

test('a detected harness still starting waits until it works', async () => {
  await withAgent([{ agent: 'codex', agent_status: 'unknown' }, { agent: 'codex', agent_status: 'working' }], async (calls) => {
    await startAgent('wTest:p1', 'codex', 'codex', 650);
    assert.deepEqual(calls, ['pane.report_metadata', 'agent.start', 'agent.get', 'agent.get']);
  });
});

test('interactive and blocked startup continue to succeed', async () => {
  for (const state of [{ agent: 'claude', agent_status: 'idle', interactive_ready: true }, { agent: 'claude', agent_status: 'blocked' }]) {
    await withAgent([state], async () => {
      await startAgent('wTest:p1', 'claude', 'claude', 50);
    });
  }
});

test('startAgent stamps the harness on the pane before it starts the agent', async () => {
  await withAgent([{ agent: 'devin', agent_status: 'working' }], async (calls) => {
    await startAgent('wTest:p1', 'devin', 'devin', 50, ['launch prompt']);
    assert.equal(calls[0], 'pane.report_metadata');
  });
});
