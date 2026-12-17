/**
 * Times one Shephrd tool call from a cloud box, from the plugin writing it to the plugin holding the reply, on the poll
 * path and on the push channel. Local only: temp folders stand in for boxes, no ssh, no provider, no herdr.
 *
 *   node --disable-warning=ExperimentalWarning scripts/bench-cloud-channel.ts
 *
 * Real: the bridge (its own timer), the scripts it sends (run by bash), the relay (bash + node child), the plugin's wait.
 * Simulated: the network. Every exec costs `EXEC_MS` (production's p50 for `instabox exec`), half before and half after
 * the script runs; every byte on the channel is late by `HOP_MS` each way (an open ssh connection measured 237 ms round
 * trip). The route answers at once, so a tool's own time is not in these numbers.
 * Both poll rows use the plugin's old 250 ms inbox wait. `cold`: no call in the 10 s before, so a 3 s poll. `hot`: 1 s.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';

const EXEC_MS = 1550;
/** One way. 118: half of a 237 ms round trip measured on an open ssh connection to a real box (n=40). */
const HOP_MS = Number(process.env.BENCH_HOP_MS ?? 118);
const BOXES = 8;
const root = mkdtempSync(path.join(os.tmpdir(), 'bench-chan-'));
process.env.SHEPHRD_DATA_DIR ??= path.join(root, 'data');

const { CloudBridge } = await import('../src/cloud/bridge.ts');
const { FakeProvider } = await import('../src/cloud/provider.ts');
const { newBoxHome } = await import('../src/cloud/fake-box.ts');
const { spawnRelay } = await import('../src/cloud/instabox.ts');
const plugin = (await import(path.resolve(import.meta.dirname, '../../plugins/claude-code/mcp/cloud-call.mjs'))) as {
  cloudCall(tool: string, args: unknown, o: { home: string }): Promise<{ ok?: boolean }>;
  takeReply(file: string): { ok?: boolean } | null;
  newCallId(): string;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Every chunk comes out `ms` later, in order (latency, not a bandwidth limit). */
function late(ms: number): Transform {
  return new Transform({
    transform(chunk, _enc, done) {
      setTimeout(() => this.push(chunk), ms);
      done();
    },
    flush: (done) => void setTimeout(done, ms + 5),
  });
}

function bash(home: string, script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn('bash', ['-s'], { env: { PATH: process.env.PATH, HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    c.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    c.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr: '' }));
    c.stdin.end(script);
  });
}

/** The wait the plugin had before the channel: a look every 250 ms. */
async function oldCall(home: string) {
  const id = plugin.newCallId();
  appendFileSync(`${home}/.shephrd/outbox.jsonl`, `${JSON.stringify({ id, v: 1, ts: Date.now(), kind: 'call', tool: 'hierarchy', args: {} })}\n`);
  for (;;) {
    const r = plugin.takeReply(`${home}/.shephrd/inbox/${id}.json`);
    if (r) return r;
    await sleep(250);
  }
}

const relays: { kill(s: NodeJS.Signals): void }[] = [];
async function run(name: string, o: { push: boolean; hotMs?: number; calls: number }) {
  const p = new FakeProvider();
  const homes = new Map<string, string>();
  p.exec = async (boxId, script) => {
    await sleep(EXEC_MS / 2);
    const out = await bash(homes.get(boxId)!, script);
    await sleep(EXEC_MS / 2);
    return out;
  };
  if (o.push)
    p.openRelay = (boxId, command) => {
      const r = spawnRelay(command, { PATH: process.env.PATH, HOME: homes.get(boxId) });
      relays.push(r);
      const stdin = late(HOP_MS);
      stdin.pipe(r.stdin);
      return { ...r, stdin, stdout: r.stdout.pipe(late(HOP_MS)) };
    };
  const bridge = new CloudBridge(p, { loopback: async () => ({ status: 200, body: { ok: true } }), reportState: async () => {}, hotMs: o.hotMs });
  const ids: string[] = [];
  for (let i = 0; i < BOXES; i++) {
    const b = await p.create({ name: `${name}-${i}`, snapshot: null, template: 't', vcpus: 1, memMib: 1, env: {}, secrets: [], meta: {}, autoSuspendMin: 1, deleteAfterHours: 1 });
    homes.set(b.id, newBoxHome(root, `${name}-${i}`));
    ids.push(b.id);
    bridge.track(b.id, `w:${name}${i}`);
  }
  bridge.start();
  while (o.push && !ids.every((id) => bridge.channelUp(id))) await sleep(20);
  const times: number[] = [];
  await Promise.all(
    ids.map(async (id) => {
      for (let i = 0; i < o.calls; i++) {
        // Calls land anywhere in a poll cycle.
        await sleep(Math.random() * 3000);
        const t0 = performance.now();
        const r = await (o.push ? plugin.cloudCall('hierarchy', {}, { home: homes.get(id)! }) : oldCall(homes.get(id)!));
        if (!r.ok) throw new Error(`${name}: a call failed`);
        times.push(performance.now() - t0);
      }
    }),
  );
  bridge.stop();
  times.sort((a, b) => a - b);
  const q = (f: number) => `${Math.round(times[Math.min(times.length - 1, Math.ceil(f * times.length) - 1)]!)} ms`;
  console.log(`${name.padEnd(10)} n=${String(times.length).padEnd(4)} p50 ${q(0.5).padEnd(9)} p90 ${q(0.9).padEnd(9)} max ${q(1)}`);
}

try {
  console.log(`simulated network: exec ${EXEC_MS} ms, channel ${HOP_MS} ms each way`);
  await Promise.all([run('poll-cold', { push: false, hotMs: 0, calls: 4 }), run('poll-hot', { push: false, calls: 4 })]);
  await run('channel', { push: true, calls: 8 });
} finally {
  for (const r of relays) r.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
process.exit(0);
