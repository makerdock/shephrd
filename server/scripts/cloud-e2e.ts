/**
 * The live cloud parity run: one real Instabox box, the real plugin, hooks and skills in it, and the real bridge and
 * return channel, against an isolated Shephrd core (`cloud/parity-harness.ts`: the server's real routers on a free port
 * with a temp data dir and a fake herdr). Never the live server on 4848, never the live `~/.shephrd`, never the real herdr.
 *
 *   npm run cloud:e2e -w @shephrd/server -- [--out <dir>]      (about 10–15 minutes; costs one small box)
 *
 * 1. `create` (a child process, so `config.ts` loads with this run's env): one box from the **bare template**
 *    (`SHEPHRD_CLOUD_SNAPSHOT` empty, so prework must install tmux and Claude Code itself), prework from the root branch
 *    (plugin refreshed from it, pinned skills, context.json), Claude Code started in tmux with the e2e brief.
 * 2. The core comes up (`startParityCore`) tracking that box as the Project agent's mirror pane.
 * 3. Box checks over exec: tmux, Claude Code, the tmux session, the plugin, the skills, context.json.
 * 4. Phase "agent": the real Claude Code in the box follows its brief (report, hierarchy, AskUserQuestion, publish_artifact,
 *    report). Its hooks stream every event up; the AskUserQuestion card is answered from the app side.
 * 5. Phase "project": a driver in the box talks MCP to the real plugin and calls **every** tool from its `tools/list` once,
 *    as the Project agent (Workspace-only tools must be refused exactly as they are locally).
 * 6. Phase "workspace": the same box re-tracked as the Workspace agent's pane calls the Workspace-only tools.
 * 7. The box is deleted (also on failure or after the 25-minute deadline), and its deletion checked.
 *
 * Output: PASS/FAIL per check on stdout and in `<out>/transcript.txt`, plus `<out>/cards.json` (the Needs-you cards the
 * box raised) and `<out>/artifacts/` (pages published from the box). Secrets are never printed: the secret check
 * compares hashes.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT_BRANCH = process.env.SHEPHRD_E2E_BASE || 'feat/cloud-sessions-full-shephrd-plugin-parit-a13a';
const REPO = 'makerdock/shephrd';
const DEADLINE_MS = 25 * 60_000;
const realHome = os.homedir();

// ---- 1. the child: create the box (prework included) and print its id ---------------------------------------------
if (process.argv[2] === 'create') {
  const tag = process.argv[3]!;
  const brief = Buffer.from(process.argv[4]!, 'base64').toString('utf8');
  const { InstaboxProvider } = await import('../src/cloud/instabox.ts');
  const { CloudBoxes } = await import('../src/cloud/lifecycle.ts');
  const boxes = new CloudBoxes(new InstaboxProvider());
  try {
    const { box } = await boxes.start({
      sessionId: `e2e-${tag}`,
      workspaceId: 'wP',
      repo: REPO,
      branch: `feat/cloud-e2e-${tag}`,
      base: ROOT_BRANCH,
      brief,
      context: { level: 'project', workspace: 'parity', parent: 'wP', skill: 'shephrd-project' },
    });
    console.log(`E2E_BOX ${JSON.stringify({ ok: true, box: box.id })}`);
  } catch (err) {
    console.log(`E2E_BOX ${JSON.stringify({ ok: false, error: (err as Error).message })}`);
  }
  process.exit(0);
}

// ---- the main run --------------------------------------------------------------------------------------------------
const t0 = Date.now();
const tag = `${new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '')}${randomBytes(2).toString('hex')}`;
const outArg = process.argv.indexOf('--out');
const out = outArg > 0 ? path.resolve(process.argv[outArg + 1]!) : fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-cloud-e2e-'));
fs.mkdirSync(out, { recursive: true });
const transcript: string[] = [];
const results: { phase: string; check: string; ok: boolean; detail: string }[] = [];
const clock = () => `${String(Math.floor((Date.now() - t0) / 60_000)).padStart(2, '0')}:${String(Math.floor(((Date.now() - t0) / 1000) % 60)).padStart(2, '0')}`;
const log = (s: string) => {
  const line = `[${clock()}] ${s}`;
  console.log(line);
  transcript.push(line);
};
const check = (phase: string, name: string, ok: boolean, detail = '') => {
  results.push({ phase, check: name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${phase} · ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cut = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n)}…` : s);

// The run's own env, before anything reads it: the bare template, one box at most, a 1 h deletion backstop, and the
// Instabox CLI's real config folder (the harness moves HOME).
process.env.SHEPHRD_CLOUD_SNAPSHOT = '';
process.env.SHEPHRD_CLOUD_TEMPLATE ||= 'agent-browser';
process.env.SHEPHRD_CLOUD_MAX = '1';
process.env.SHEPHRD_CLOUD_DELETE_AFTER_H = '1';
process.env.XDG_CONFIG_HOME ||= path.join(realHome, '.config');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-e2e-core-'));
process.env.SHEPHRD_DATA_DIR = path.join(work, 'child-data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR);

const BRIEF = `You are the agent of a Shephrd cloud end-to-end check, running in an Instabox box. Do exactly these steps, in order, then end your turn. Do not edit, commit or push anything in the repo.
1. Call the shephrd MCP tool report_to_workspace with status "started" and summary "e2e agent started in an Instabox box".
2. Call the shephrd MCP tool hierarchy and note your level.
3. Use the AskUserQuestion tool once: question "Which check should run first?", header "E2E", two options: "Tools" (description "every MCP tool") and "Hooks" (description "every hook event").
4. Write a small self-contained HTML page to ~/e2e/agent-page/index.html: a heading "Published by Claude Code from an Instabox box", a line with your level from step 2, and a line with the answer you got in step 3. Then call the shephrd MCP tool publish_artifact with title "Published from a cloud box" and path set to that file's absolute path.
5. Call the shephrd MCP tool report_to_workspace with status "progress" and a summary that names the artifact id publish_artifact returned.
Then stop.`;

let boxId: string | null = null;
let core: Awaited<ReturnType<typeof import('../src/cloud/parity-harness.ts').startParityCore>> | null = null;
let provider: import('../src/cloud/provider.ts').BoxProvider | null = null;
let stopAnswering = false;

const deadline = setTimeout(() => {
  check('run', `finished within ${DEADLINE_MS / 60_000} minutes`, false, 'deadline hit; deleting the box');
  void finish(2);
}, DEADLINE_MS);
deadline.unref?.();

async function childCreate(): Promise<{ ok: boolean; box?: string; error?: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename, 'create', tag, Buffer.from(BRIEF).toString('base64')], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => process.stderr.write(d));
    p.on('exit', () => {
      const line = stdout.split('\n').find((l) => l.startsWith('E2E_BOX '));
      resolve(line ? JSON.parse(line.slice(8)) : { ok: false, error: `create exited without a result: ${cut(stdout)}` });
    });
  });
}

let finishing = false;
async function finish(code: number) {
  if (finishing) return;
  finishing = true;
  stopAnswering = true;
  try {
    const { InstaboxProvider } = await import('../src/cloud/instabox.ts');
    const p = provider ?? new InstaboxProvider();
    // Every box this run labelled, not only the one we know of (a crashed create could have left one).
    const mine = (await p.list({ shephrd_session: `e2e-${tag}` }).catch(() => [])).map((b) => b.id);
    for (const id of new Set([...(boxId ? [boxId] : []), ...mine])) {
      await p.remove(id).catch((err) => log(`deleting ${id} failed: ${(err as Error).message}`));
      log(`deleted box ${id}`);
    }
    await sleep(3000);
    const left = (await p.list({ shephrd_session: `e2e-${tag}` }).catch(() => [{ id: '?' }])).map((b) => b.id);
    check('cleanup', 'box deleted', left.length === 0, left.length ? `still listed: ${left.join(', ')}` : `no box labelled e2e-${tag} remains`);
  } catch (err) {
    log(`cleanup error: ${(err as Error).message}`);
  }
  await core?.close().catch(() => {});
  const passed = results.filter((r) => r.ok).length;
  log(`${passed} of ${results.length} checks passed in ${clock()} (box ${boxId ?? 'none'})`);
  fs.writeFileSync(path.join(out, 'transcript.txt'), `${transcript.join('\n')}\n`);
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`output: ${out}`);
  process.exit(code || (results.every((r) => r.ok) ? 0 : 1));
}
process.on('SIGINT', () => void finish(130));

try {
  // ---- 1. create ----------------------------------------------------------------------------------------------------
  log(`creating one box from the bare template (${process.env.SHEPHRD_CLOUD_TEMPLATE}), prework from ${ROOT_BRANCH}`);
  const created = await childCreate();
  check('setup', 'box created and prework finished (tmux and Claude Code installed on a bare template)', created.ok, created.ok ? `box ${created.box}` : cut(created.error ?? '', 600));
  if (!created.ok) await finish(1);
  boxId = created.box!;

  // ---- 2. the isolated core -----------------------------------------------------------------------------------------
  // `instabox.ts` imports `config.ts`, which must first load with the harness's env (its port, data dir and fake herdr
  // socket), so the real provider is loaded lazily, on the bridge's first call, after `startParityCore` set that env.
  type P = import('../src/cloud/provider.ts').BoxProvider;
  let realP: Promise<P> | null = null;
  const realProvider = () => (realP ??= import('../src/cloud/instabox.ts').then((m) => new m.InstaboxProvider() as P));
  const NONE = 'e2e-no-box';
  // The harness tracks a second box for the Workspace pane; this run has one box, so that id answers nothing.
  provider = {
    name: 'instabox',
    create: async (o) => (await realProvider()).create(o),
    list: async (m) => (await realProvider()).list(m),
    // This box runs no Claude Code to take a Message (prompt.ts), so a Message is answered as taken.
    exec: async (id, s, o) => (s.includes('SHEPHRD_PROMPT') ? { code: 0, stdout: 'SHEPHRD_PROMPT {"ok":true,"how":"transcript"}\n', stderr: '' } : id === NONE ? { code: 1, stdout: '', stderr: 'no box' } : (await realProvider()).exec(id, s, o)),
    remove: async (id) => (await realProvider()).remove(id),
    stop: async (id) => (await realProvider()).stop(id),
    resume: async (id) => (await realProvider()).resume(id),
    spentToday: async () => (await realProvider()).spentToday(),
    lease: async (id, t, ttl) => (id === NONE ? undefined : (await realProvider()).lease(id, t, ttl)),
    releaseLease: async (id, t) => (id === NONE ? undefined : (await realProvider()).releaseLease(id, t)),
    attachArgv: (id, cmd) => ['instabox', 'ssh', id, '--', ...cmd],
  };
  const { startParityCore, PROJECT_PANE, WS_PANE, PROJECT_TAB } = await import('../src/cloud/parity-harness.ts');
  core = await startParityCore({ provider, dir: work, boxes: { project: boxId, workspace: NONE }, pumpMs: 1000 });
  const real = await realProvider();
  const { config } = await import('../src/config.ts');
  if (config.port === 4848 || !config.herdrSocket.startsWith(work) || !config.dataDir.startsWith(work)) throw new Error(`the core is not isolated (port ${config.port}, herdr ${config.herdrSocket}, data ${config.dataDir})`);
  log(`isolated core on 127.0.0.1:${core.port} (data ${process.env.SHEPHRD_DATA_DIR}); live server and herdr untouched`);
  const { pendingPrompts } = await import('../src/prompts/pending.ts');
  const { secretRequests } = await import('../src/secrets/requests.ts');
  const c = core;
  const exec = (script: string, timeoutMs = 60_000) => real.exec(boxId!, script, { timeoutMs });

  // Answer what the box puts in front of "the user": AskUserQuestion / permission cards and secret requests.
  const secret = randomBytes(18).toString('base64url');
  const secretHash = createHash('sha256').update(`E2E_API_KEY=${secret}`).digest('hex');
  const answered = { prompts: 0, secrets: 0 };
  void (async () => {
    while (!stopAnswering) {
      for (const p of pendingPrompts.all().filter((x) => x.paneId === PROJECT_PANE)) {
        const body = p.kind === 'question' ? { answers: p.questions.map((q) => ({ choices: [q.options[0]!.n] })) } : { answers: [{ choices: [p.options.find((o) => o.effect === 'allow')!.n] }] };
        const r = await c.appCall('POST', `/api/prompts/${p.id}/answer`, body).catch(() => null);
        if (r?.status === 200) answered.prompts++;
      }
      for (const req of secretRequests.forWorkspace('wP')) {
        const r = await c.appCall('POST', `/api/secrets/${req.id}/answer`, { value: secret }).catch(() => null);
        if (r?.status === 200) answered.secrets++;
      }
      await sleep(500);
    }
  })();

  // ---- 3. the box itself --------------------------------------------------------------------------------------------
  const facts = await exec(`set +e
grep -qs 'install.*tmux' /var/log/apt/history.log && echo tmux_by=prework-apt || echo tmux_by=template
echo "claude_npm=$(npm ls -g --depth=0 2>/dev/null | grep -c claude-code)"
echo "tmux=$(command -v tmux)"
echo "claude=$(command -v claude)"
tmux has-session -t agent 2>/dev/null && echo session=up || echo session=down
claude plugin list 2>/dev/null | grep -i shephrd | head -1 | sed 's/^/plugin=/'
[ -f /data/shephrd-plugin/plugins/claude-code/mcp/cloud-call.mjs ] && echo plugin_from_base=yes
for s in fleet-dispatch fleet-task to-issues; do [ -f "$HOME/.claude/skills/$s/SKILL.md" ] && echo "skill=$s"; done
for s in composio swift-lsp simfleet gui-automation; do [ -e "$HOME/.claude/skills/$s" ] && echo "denied_skill=$s"; done
ls "$HOME/.claude/skills" 2>/dev/null | grep -c '^asc-' | sed 's/^/asc_skills=/'
cat "$HOME/.shephrd/context.json" 2>/dev/null | sed 's/^/context=/'
`);
  const f = facts.stdout;
  check('box', 'tmux installed', /tmux=\/\S+/.test(f), `${cut(f.match(/tmux=.*/)?.[0] ?? 'missing')} · ${f.match(/tmux_by=.*/)?.[0] ?? ''} · ${f.match(/claude_npm=.*/)?.[0] ?? ''}`);
  check('box', 'Claude Code installed', /claude=\/\S+/.test(f), cut(f.match(/claude=.*/)?.[0] ?? 'missing'));
  check('box', 'Claude Code running in the tmux session the mirror pane attaches to', f.includes('session=up'));
  check('box', `shephrd plugin installed from ${ROOT_BRANCH}`, /plugin=/.test(f) && f.includes('plugin_from_base=yes'), cut(f.match(/plugin=.*/)?.[0] ?? 'not listed'));
  const skills = [...f.matchAll(/^skill=(.*)$/gm)].map((m) => m[1]);
  check('box', 'pinned skills installed (fleet-dispatch, fleet-task, to-issues)', skills.length === 3, skills.join(', ') || 'none');
  check('box', 'no denied skill (composio, swift-lsp, simfleet, asc-*, gui-automation)', !/denied_skill=/.test(f) && /asc_skills=0/.test(f));
  check('box', 'context.json written (Project agent)', /context=.*"level":"project"/.test(f), cut(f.match(/context=.*/)?.[0] ?? 'missing'));

  // ---- 4. the real agent and its hooks ------------------------------------------------------------------------------
  log('phase agent: Claude Code in the box follows its brief; hooks stream up');
  const agentEnd = Date.now() + 8 * 60_000;
  const reportsOf = () => c.seen.filter((s) => s.paneId === PROJECT_PANE && s.route === '/api/mcp/report');
  for (;;) {
    c.bridge.markWorking(PROJECT_PANE);
    const progress = reportsOf().some((s) => s.status === 200) && reportsOf().length >= 2;
    const stopped = c.seen.some((s) => s.event === 'Stop');
    if ((progress && stopped) || Date.now() > agentEnd) break;
    await sleep(2000);
  }
  const events = new Set(c.seen.filter((s) => s.paneId === PROJECT_PANE && s.event).map((s) => s.event!));
  log(`hook events seen from the box: ${[...events].join(', ') || 'none'}`);
  if (!events.size) {
    // What the agent's screen shows (the last lines of its tmux pane) and how much it wrote, to say why.
    const d = await exec(`tmux capture-pane -p -t agent 2>&1 | grep -v '^\\s*$' | tail -25; echo "outbox_lines=$(wc -l < "$HOME/.shephrd/outbox.jsonl")"`);
    log(`agent screen (tail):\n${d.stdout.split('\n').map((l) => `    | ${cut(l, 150)}`).join('\n')}`);
  }
  for (const e of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) check('agent', `hook ${e} reached the core`, events.has(e));
  const toolCalls = c.seen.filter((s) => s.paneId === PROJECT_PANE && !s.event).map((s) => `${s.method} ${s.route.split('?')[0]} ${s.status}`);
  log(`agent's calls: ${toolCalls.join(' · ') || 'none'}`);
  check('agent', 'report_to_workspace (started) delivered', reportsOf().some((s) => s.status === 200));
  check('agent', 'hierarchy answered through the inbox', c.seen.some((s) => s.paneId === PROJECT_PANE && s.route === '/api/mcp/hierarchy' && s.status === 200));
  check('agent', 'AskUserQuestion card raised from the box and answered back through the inbox', answered.prompts >= 1 && c.seen.some((s) => s.paneId === PROJECT_PANE && /\/api\/hooks\/claude\/prompt/.test(s.route)), `${answered.prompts} answered`);
  check('agent', 'publish_artifact from the box (file pulled, art- id back)', c.seen.some((s) => s.paneId === PROJECT_PANE && s.route === '/api/mcp/artifacts' && s.status === 200));

  // ---- 5. every tool as the Project agent ---------------------------------------------------------------------------
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const alignment = async () => String((await c.appCall('POST', '/api/alignments', { orchestratorId: PROJECT_TAB, topic: 'E2E' })).body?.id);
  const reminder = async (n: number) => {
    const r = await c.appCall('POST', '/api/mcp/reminders', { title: `E2E reminder ${n}`, task: `check e2e step ${n}`, when: `${n + 2}d` }, WS_PANE);
    return String(r.body?.id ?? r.body?.reminder?.id);
  };
  type Expect = 'ok' | { error: RegExp; why: string };
  const WS_ONLY: Expect = { error: /Workspace agent|workspace|403|not allowed|only/i, why: 'Workspace-only, refused for a Project exactly as locally' };
  const project: Record<string, { args: Record<string, unknown>; expect: Expect }> = {
    hierarchy: { args: {}, expect: 'ok' },
    read_agent: { args: { paneId: PROJECT_PANE, lines: 20 }, expect: 'ok' },
    message_project: { args: { orchestrator: PROJECT_TAB, text: 'e2e' }, expect: WS_ONLY },
    start_project: { args: { prompt: 'E2E child' }, expect: WS_ONLY },
    spawn_worker: { args: { title: 'E2E slice', brief: 'Do the e2e slice.' }, expect: { error: /already running|SHEPHRD_CLOUD_MAX|cap/i, why: 'reaches the core spawn and is refused by the one-box cap (a second box is outside this run)' } },
    start_idea_from_description: { args: { description: 'An e2e idea: every tool from a box.', name: `e2e-idea-${tag}` }, expect: 'ok' },
    graduate_idea: { args: { id: `e2e-idea-${tag}` }, expect: { error: /404/, why: 'pre-existing 404, same as local' } },
    report_plan: { args: { title: 'E2E plan', waves: [{ title: 'Wave 1', todos: [{ id: 't1', title: 'E2E', status: 'running' }] }] }, expect: 'ok' },
    report_to_workspace: { args: { status: 'progress', summary: 'E2E driver: every tool from the box.', media: ['__HOME__/e2e/shots/proof.png'] }, expect: 'ok' },
    answer_question: { args: { question: 'Is the e2e running?', answer: 'Yes.' }, expect: WS_ONLY },
    ask_decision: { args: { question: 'Ship cloud parity?', choices: [{ label: 'Ship', recommended: true }, { label: 'Wait' }] }, expect: WS_ONLY },
    list_open_cards: { args: {}, expect: 'ok' },
    resolve_card: { args: { card: 'feedback:fb-e2e', reason: 'e2e' }, expect: WS_ONLY },
    request_secret: { args: { name: 'E2E_API_KEY', why: 'The e2e checks the secret path.', howTo: '1. Go.' }, expect: 'ok' },
    publish_artifact: { args: { title: 'E2E page from the driver', path: '__HOME__/e2e/site/index.html' }, expect: 'ok' },
    list_artifacts: { args: {}, expect: 'ok' },
    canvas_read: { args: { canvasId: 'cnv-000000000000' }, expect: { error: /no such canvas/, why: 'no such canvas: a 404, same as local' } },
    figma_files: { args: {}, expect: 'ok' },
    canvas_export: { args: { canvasId: 'cnv-000000000000' }, expect: { error: /no such canvas/, why: 'no such canvas: a 404, same as local' } },
    add_routine: { args: { title: 'E2E routine', question: 'Is the e2e green?', everyMin: 60 }, expect: 'ok' },
    add_reminder: { args: { title: 'E2E', task: 'e2e', when: '3d' }, expect: WS_ONLY },
    list_reminders: { args: {}, expect: WS_ONLY },
    cancel_reminder: { args: { id: 'rm-e2e-none' }, expect: WS_ONLY },
    snooze_reminder: { args: { id: 'rm-e2e-none', for: '1h' }, expect: WS_ONLY },
    prodwatch_query: { args: { anomalyId: 'an-e2e-none' }, expect: { error: /No anomaly an-e2e-none/, why: 'no such anomaly: a 404, same as local' } },
    recall: { args: { query: 'parity', limit: 3 }, expect: 'ok' },
    ask_alignment_question: { args: { alignmentId: await alignment(), text: 'Which tool first?', options: ['hierarchy', 'recall'] }, expect: 'ok' },
    finish_alignment: { args: { alignmentId: await alignment(), outcome: 'saved' }, expect: 'ok' },
    book_meeting: { args: { kind: 'review', title: 'E2E review', startsAt: '2030-01-07T10:00:00Z' }, expect: 'ok' },
    read_playbook: { args: { scope: 'global' }, expect: 'ok' },
    update_playbook: { args: { op: 'append-rule', section: 'E2E', rule: 'E2E rule', reason: 'the e2e' }, expect: WS_ONLY },
  };

  /** Run the MCP driver in the box: initialize, tools/list, then each call in order through the real plugin. */
  const drive = async (calls: { tool: string; args: Record<string, unknown> }[]) => {
    const driver = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
const home = process.env.HOME;
fs.mkdirSync(home + '/e2e/shots', { recursive: true });
fs.mkdirSync(home + '/e2e/site', { recursive: true });
fs.writeFileSync(home + '/e2e/shots/proof.png', Buffer.from('${PNG}', 'base64'));
fs.writeFileSync(home + '/e2e/site/index.html', '<!doctype html><meta charset="utf-8"><title>E2E</title><h1>Published by the e2e driver from an Instabox box</h1>');
const calls = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
const mcp = spawn('node', ['/data/shephrd-plugin/plugins/claude-code/mcp/shephrd-mcp.mjs'], { env: { ...process.env, SHEPHRD_CLOUD: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
readline.createInterface({ input: mcp.stdout }).on('line', (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch {} });
let n = 0;
const rpc = (method, params, ms = 240000) => new Promise((resolve) => {
  const id = ++n;
  const t = setTimeout(() => { waiting.delete(id); resolve({ timeout: true }); }, ms);
  waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
});
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
const list = await rpc('tools/list', {});
console.log('E2E_LIST ' + JSON.stringify((list.result?.tools ?? []).map((t) => t.name)));
for (const c of calls) {
  const args = JSON.parse(JSON.stringify(c.args).replaceAll('__HOME__', home));
  const started = Date.now();
  const r = await rpc('tools/call', { name: c.tool, arguments: args });
  const text = r.timeout ? 'driver timeout' : (r.result?.content ?? []).map((x) => x.text).join('\\n') || JSON.stringify(r.error ?? r.result);
  console.log('E2E_CALL ' + JSON.stringify({ tool: c.tool, isError: !!(r.timeout || r.error || r.result?.isError), ms: Date.now() - started, text: text.slice(0, 1500) }));
}
mcp.kill();
process.exit(0);
`;
    const script = `set -e
mkdir -p "$HOME/e2e"
printf %s '${Buffer.from(driver).toString('base64')}' | base64 -d > "$HOME/e2e/driver.mjs"
cd "$HOME/e2e" && node driver.mjs '${Buffer.from(JSON.stringify(calls)).toString('base64')}'
`;
    const keep = setInterval(() => c.bridge.markWorking(PROJECT_PANE) as unknown, 1000);
    const r = await exec(script, 15 * 60_000);
    clearInterval(keep);
    const listed: string[] = JSON.parse(r.stdout.match(/^E2E_LIST (.*)$/m)?.[1] ?? '[]');
    const got = [...r.stdout.matchAll(/^E2E_CALL (.*)$/gm)].map((m) => JSON.parse(m[1]!) as { tool: string; isError: boolean; ms: number; text: string });
    if (r.code !== 0) log(`driver exit ${r.code}: ${cut(r.stderr, 400)}`);
    return { listed, got };
  };

  log('phase project: every tool from the plugin, once, as the Project agent');
  const listedOnly = await drive([]);
  const tools = listedOnly.listed;
  check('project', 'the plugin in the box lists its tools', tools.length > 0, `${tools.length} tools`);
  const missing = tools.filter((t) => !project[t]);
  check('project', 'every listed tool has a live check', missing.length === 0, missing.length ? `no check for: ${missing.join(', ')}` : '');
  // spawn_worker needs the Workspace's folder (a Worker clones from it); with it, it reaches the cloud caps.
  const withRoot = new Set(['spawn_worker']);
  const A = await drive(tools.filter((t) => project[t] && !withRoot.has(t)).map((t) => ({ tool: t, args: project[t]!.args })));
  c.setRoot(true);
  A.got.push(...(await drive([...withRoot].filter((t) => tools.includes(t)).map((t) => ({ tool: t, args: project[t]!.args })))).got);
  c.setRoot(false);
  for (const g of A.got) {
    const e = project[g.tool]!.expect;
    const ok = e === 'ok' ? !g.isError && !/"pending":\s*true/.test(g.text) : g.isError && e.error.test(g.text);
    check('project', g.tool, ok, `${(g.ms / 1000).toFixed(1)} s · ${e === 'ok' ? '' : `${e.why}: `}${cut(g.text.replace(/\s+/g, ' '), 140)}`);
  }
  for (const t of tools.filter((t) => project[t] && !A.got.some((g) => g.tool === t))) check('project', t, false, 'no result from the driver');
  // Undo what would keep running: a routine checks a model on its next tick.
  for (const g of A.got.filter((x) => x.tool === 'add_routine' && !x.isError)) {
    const id = g.text.match(/"id":\s*"([^"]+)"/)?.[1];
    if (id) log(`cancelled the e2e routine ${id}: HTTP ${(await c.appCall('POST', `/api/routines/${id}/cancel`)).status}`);
  }
  // request_secret: the value is in the box's env file (compared by hash, never printed), and nowhere in the transcript.
  const envCheck = await exec(`grep -E '^E2E_API_KEY=' "$HOME/.config/shephrd/env" | tail -1 | tr -d '\\n' | sha256sum | cut -d' ' -f1; stat -c %a "$HOME/.config/shephrd/env"`);
  const [hash, mode] = envCheck.stdout.trim().split('\n');
  check('project', 'request_secret wrote the value into the box env file only (hash match, 0600)', answered.secrets >= 1 && hash === secretHash && mode === '600', `answered ${answered.secrets}, mode ${mode}`);
  check('project', 'the secret value appears nowhere in the run output', !transcript.join('\n').includes(secret) && !A.got.some((g) => g.text.includes(secret)));

  // ---- 6. the Workspace-only tools, as the Workspace agent ----------------------------------------------------------
  log('phase workspace: the same box re-tracked as the Workspace agent pane');
  c.bridge.untrack(boxId);
  await exec(': > "$HOME/.shephrd/outbox.jsonl"; rm -f "$HOME/.shephrd/inbox/"*.json');
  c.bridge.track(boxId, WS_PANE, 'working');
  const ws: Record<string, Record<string, unknown>> = {
    ask_decision: { question: 'Merge the cloud parity run into main?', choices: [{ label: 'Merge', recommended: true, description: 'Parity suite and the live run are green' }, { label: 'Hold' }] },
    message_project: { orchestrator: PROJECT_TAB, text: 'E2E: the Workspace agent says carry on.' },
    answer_question: { question: 'Did the e2e reach the Workspace tools?', answer: 'Yes.' },
    add_reminder: { title: 'E2E reminder', task: 'check the e2e', when: '3d' },
    list_reminders: {},
    cancel_reminder: { id: await reminder(1) },
    snooze_reminder: { id: await reminder(2), for: '1h' },
    update_playbook: { op: 'append-rule', section: 'E2E', rule: 'Cloud boxes report through the outbox', reason: 'the e2e' },
  };
  const keepWs = setInterval(() => c.bridge.markWorking(WS_PANE) as unknown, 1000);
  const B = await drive(Object.entries(ws).map(([tool, args]) => ({ tool, args })));
  c.setRoot(true);
  B.got.push(...(await drive([{ tool: 'start_project', args: { prompt: 'E2E child Project started by the Workspace agent', label: 'E2E child' } }])).got);
  c.setRoot(false);
  clearInterval(keepWs);
  for (const g of B.got) check('workspace', g.tool, !g.isError && !/"pending":\s*true/.test(g.text), `${(g.ms / 1000).toFixed(1)} s · ${cut(g.text.replace(/\s+/g, ' '), 140)}`);

  // ---- proof material -----------------------------------------------------------------------------------------------
  const cards = (await c.appCall('GET', '/api/workspaces/wP/attention')).body;
  fs.writeFileSync(path.join(out, 'cards.json'), JSON.stringify(cards, null, 2));
  const arts = path.join(out, 'artifacts');
  fs.mkdirSync(arts, { recursive: true });
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const file of walk(path.join(work, 'data')).filter((x) => x.endsWith('.html') && /Published by/.test(fs.readFileSync(x, 'utf8')))) {
    fs.copyFileSync(file, path.join(arts, `${path.basename(path.dirname(file))}.html`));
  }
  log(`saved ${Array.isArray(cards) ? cards.length : Object.keys(cards ?? {}).length} card(s) and ${fs.readdirSync(arts).length} artifact page(s) to ${out}`);
  await finish(0);
} catch (err) {
  check('run', 'completed without aborting', false, (err as Error).stack ?? (err as Error).message);
  await finish(1);
}
