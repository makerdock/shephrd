// A real round trip against a running server: `SHEPHRD_PORT=4959 node scripts/e2e-terminal.ts` (default port 4848 — point it at a scratch server).
// Opens a shell, runs pwd / ls / cd .. / git status, stops a `sleep 100`, and prints what the Terminal window would show.
const base = `http://localhost:${process.env.SHEPHRD_PORT ?? 4848}/api`;
const post = async (path: string, body?: unknown) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'X-Shephrd': '1', 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
};
const made = await post('/terminals', { cwd: process.cwd() });
if (made.status !== 201) throw new Error(`open failed: ${made.status} ${JSON.stringify(made.json)}`);
const id = made.json.id as string;
let cwd = made.json.cwd as string;
let running = false;
const controller = new AbortController();
const res = await fetch(`${base}/terminals/${id}/stream`, { signal: controller.signal });
const decoder = new TextDecoder();
let buffer = '';
const waiters: (() => void)[] = [];
(async () => {
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      if (!frame.startsWith('data: ')) continue;
      const ev = JSON.parse(frame.slice(6));
      if (ev.type === 'output') process.stdout.write(ev.text);
      if (ev.type === 'state') {
        running = ev.running;
        cwd = ev.cwd;
        waiters.splice(0).forEach((w) => w());
      }
    }
  }
})().catch(() => {});
const idle = () => new Promise<void>((r) => { const check = () => (running ? waiters.push(check) : r()); check(); });
const run = async (command: string) => {
  process.stdout.write(`\n${cwd} $ ${command}\n`);
  running = true;
  await post(`/terminals/${id}/run`, { command });
  await new Promise((r) => setTimeout(r, 150));
  await idle();
};
for (const c of ['pwd', 'ls', 'cd ..', 'pwd', 'git status --short | head -5']) await run(c);
process.stdout.write(`\n${cwd} $ sleep 100\n`);
running = true;
await post(`/terminals/${id}/run`, { command: 'sleep 100' });
await new Promise((r) => setTimeout(r, 1000));
process.stdout.write('^C\n');
await post(`/terminals/${id}/interrupt`);
await new Promise((r) => setTimeout(r, 150));
await idle();
await run('echo still alive');
await fetch(`${base}/terminals/${id}`, { method: 'DELETE', headers: { 'X-Shephrd': '1' } });
const refused = await fetch(`${base}/terminals`, { method: 'POST' });
process.stdout.write(`\n[no X-Shephrd header → ${refused.status} ${JSON.stringify(await refused.json())}]\n`);
controller.abort();
process.exit(0);
