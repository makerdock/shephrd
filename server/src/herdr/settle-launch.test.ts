import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// A private socket, never the user's herdr.
const dir = fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shr-settle-'));
process.env.HERDR_SOCKET_PATH = path.join(dir, 'herdr.sock');
const { LAUNCH_SETTLE_MS, launchPokeTimes, settleLaunch, startAgent } = await import('./client.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The watch's timer is unref'd (it never keeps herdr's client alive), so a test with no socket open holds the loop itself. */
async function holdLoop<T>(run: () => Promise<T>): Promise<T> {
  const keep = setInterval(() => {}, 1_000);
  try {
    return await run();
  } finally {
    clearInterval(keep);
  }
}

/** A herdr that answers `agent.get` with these `launch_pending` values in turn (the last one repeats). */
async function withHerdr(pending: (boolean | 'gone')[], run: (calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  let n = 0;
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
        if (req.method !== 'agent.get') {
          socket.write(JSON.stringify({ id: req.id, result: {} }) + '\n');
          continue;
        }
        const p = pending[Math.min(n++, pending.length - 1)];
        const reply =
          p === 'gone'
            ? { id: req.id, error: { code: 'not_found', message: 'agent target not found' } }
            : { id: req.id, result: { agent: { agent: 'claude', agent_status: 'working', ...(p ? { launch_pending: true } : {}) } } };
        socket.write(JSON.stringify(reply) + '\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(process.env.HERDR_SOCKET_PATH, resolve));
  try {
    await run(calls);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test('agent.get is sent just past each of herdr’s launch timers, never on or before one', () => {
  assert.deepEqual(launchPokeTimes(60_000), [3_250, 60_250, 62_250]);
  for (const t of launchPokeTimes(60_000)) assert.ok(t > LAUNCH_SETTLE_MS);
  // A timeout at or under the settle delay (tests; herdr refuses it) leaves only the settle read.
  assert.deepEqual(launchPokeTimes(50), [3_250]);
  assert.deepEqual(launchPokeTimes(100, 20), [270, 350, 2_350]);
});

test('a Session still working on its launch prompt is asked again after the timeout, then left alone', async () => {
  // The regression: startAgent returned on `working` and nobody read the launch again, so herdr span until the turn ended.
  await withHerdr([true, false], async (calls) => {
    const started = Date.now();
    await settleLaunch('wSettle:p1', 100, { settleMs: 20 }).done;
    assert.deepEqual(calls, ['agent.get', 'agent.get']);
    assert.ok(Date.now() - started >= 350, 'the second read comes after the launch timeout');
  });
});

test('a launch that is already over is read once', async () => {
  await withHerdr([false], async (calls) => {
    await settleLaunch('wSettle:p2', 100, { settleMs: 20 }).done;
    assert.deepEqual(calls, ['agent.get']);
  });
});

test('a pane that is gone ends the watch', async () => {
  await withHerdr(['gone'], async (calls) => {
    await settleLaunch('wSettle:p3', 100, { settleMs: 20 }).done;
    assert.deepEqual(calls, ['agent.get']);
  });
});

test('a read herdr did not answer still leaves the next one owed', async () => {
  // Nothing listens on the socket: every read fails with a socket error, which is not "the pane is gone".
  const { HerdrError } = await import('./client.ts');
  let reads = 0;
  const pending = async () => {
    if (reads++ === 0) throw new HerdrError('timeout', 'herdr agent.get timed out');
    return false;
  };
  await holdLoop(() => settleLaunch('wSettle:p7', 100, { settleMs: 20, pending }).done);
  assert.equal(reads, 2);
});

test('herdr never saying the launch is over costs three reads, no more', async () => {
  let reads = 0;
  await holdLoop(() => settleLaunch('wSettle:p4', 40, { settleMs: 10, pending: async () => (reads++, true) }).done);
  assert.equal(reads, launchPokeTimes(40, 10).length);
  assert.equal(reads, 3);
});

test('a second start on the same pane replaces the first watch', async () => {
  let first = 0;
  let second = 0;
  const a = settleLaunch('wSettle:p5', 100, { settleMs: 20, pending: async () => (first++, false) });
  const b = settleLaunch('wSettle:p5', 100, { settleMs: 20, pending: async () => (second++, false) });
  await holdLoop(() => Promise.all([a.done, b.done]));
  assert.equal(first, 0);
  assert.equal(second, 1);
});

test('startAgent keeps reading the launch after it returns on a working agent', async () => {
  await withHerdr([true, false], async (calls) => {
    await startAgent('wSettle:p6', 'claude', 'claude', 50, ['launch prompt']);
    // What startAgent used to leave it at: herdr then span a core until the Session's first turn ended.
    assert.deepEqual(calls, ['pane.report_metadata', 'agent.start', 'agent.get']);
    const deadline = Date.now() + LAUNCH_SETTLE_MS + 3_000;
    while (calls.length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(calls, ['pane.report_metadata', 'agent.start', 'agent.get', 'agent.get'], 'one more agent.get, just past herdr’s settle delay');
  });
});
