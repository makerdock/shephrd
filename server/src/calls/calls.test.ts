import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { AttentionItem, CallSession, Orchestrator, OutcomeDecisionKind, PendingPromptAnswer } from '@shephrd/shared';
import { redactDeep } from '../redact.ts';
import { redactJsonBodies } from '../http/redact-out.ts';
import type { StandupFacts, WorkspaceFacts } from '../workspace-agent/standups.ts';
import { Calls, MAX_CALL_SEC, callSummary, cleanTopic, type CallDeps } from './calls.ts';
import { callInstructions } from './context.ts';
import { REALTIME_MODEL, REALTIME_VOICE, SECRET_TTL_SEC, mintBody, openaiKey, openaiProvider } from './openai.ts';
import { ProviderError, type VoiceProvider } from './provider.ts';
import { callsRouter } from './routes.ts';
import { CALL_USD_PER_MIN, DEFAULT_DAILY_CAP_USD, callCostUsd, dailyCapUsd, dayKey } from './spend.ts';
import { CALL_TOOLS, runTool } from './tools.ts';

/** A fake key with a shape `redact.ts` would NOT catch on its own, so the tests prove the literal scrubbing too. */
const KEY = 'fake-openai-key-QWERTY123456789';
const SECRET = 'ek_68af296e8e408191a1120ab6383263c2';

// ---- fixtures --------------------------------------------------------------------------------------------------

const session = (id: string, name: string, extra: Partial<Orchestrator> = {}) =>
  ({ id, name, workspaceId: 'w1', level: 'project', leadPaneId: `${id}:p1`, status: 'idle', needsYou: false, session: { branch: `feat/${name.toLowerCase().replace(/\s+/g, '-')}` }, agents: [], spawned: [], ...extra }) as unknown as Orchestrator;

const SESSIONS = [session('w1:t1', 'Share links'), session('w1:t2', 'Billing fix', { status: 'blocked', needsYou: true })];

const card = (c: Partial<AttentionItem> & { id: string; title: string }): AttentionItem => ({
  workspaceId: 'w1',
  kind: 'blocked',
  summary: '',
  at: 0,
  orchestratorId: null,
  paneId: null,
  requestId: null,
  pr: null,
  options: [],
  actions: [],
  ...c,
});

const CARDS: AttentionItem[] = [
  card({
    id: 'prompt:p1',
    title: 'Billing fix: Which approach?',
    headline: 'Billing fix asks how to retry failed charges.',
    prompt: {
      id: 'p1',
      paneId: 'w1:t2:p1',
      kind: 'question',
      title: 'Which approach?',
      body: '',
      options: [
        { n: 1, label: 'Queue retries', description: null },
        { n: 2, label: 'Retry inline', description: null },
      ],
      multiSelect: false,
      questions: [{ header: null, question: 'Which approach?', options: [], multiSelect: false, layout: 'buttons' }],
      tool: null,
      command: null,
      alwaysRule: null,
      freeText: true,
      createdAt: 0,
      expiresAt: 0,
    },
  }),
  card({
    id: 'prompt:p2',
    title: 'Share links: run a command?',
    prompt: {
      id: 'p2',
      paneId: 'w1:t1:p1',
      kind: 'permission',
      title: 'Bash',
      body: '',
      options: [
        { n: 1, label: 'Yes', description: null, effect: 'allow' },
        { n: 2, label: "Yes, and don't ask again", description: null, effect: 'allow-always' },
        { n: 3, label: 'No', description: null, effect: 'deny' },
      ],
      multiSelect: false,
      questions: [{ header: 'Bash', question: 'run?', options: [], multiSelect: false, layout: 'buttons' }],
      tool: 'Bash',
      command: 'npm test',
      alwaysRule: null,
      freeText: true,
      createdAt: 0,
      expiresAt: 0,
    },
  }),
  card({ id: 'outcome:req_1', kind: 'plan', title: 'Plan ready: Search revamp', summary: 'A plan in 3 waves.', actions: ['approve', 'request-changes', 'open', 'dismiss'] }),
  card({ id: 'ask:req_2', kind: 'approval', title: 'Merge PR 12 now?', options: [{ key: 'merge', label: 'Merge', description: null }, { key: 'later', label: 'Not now', description: null }], actions: ['answer'] }),
  card({ id: 'pr:https://github.com/o/r/pull/12', kind: 'pr', title: 'Review Share links', actions: ['merge', 'open', 'dismiss'] }),
];

const agentFacts = (over: Partial<StandupFacts>): StandupFacts => ({
  id: 'w1:t1',
  workspaceId: 'w1',
  kind: 'project',
  orchestratorId: 'w1:t1',
  name: 'Share links',
  branch: 'feat/share-links',
  status: 'working',
  needsYou: false,
  prompt: null,
  stillRunning: 'a test run',
  plan: '"Share links" running, 1/3 todos merged',
  doneTodos: [],
  runningTodos: ['Staging links'],
  blockedTodos: [],
  queuedTodos: [],
  prs: [],
  reports: [],
  activity: [],
  lastReply: 'Pushed the staging fix.',
  lastActiveAt: 0,
  ...over,
});

const FACTS: WorkspaceFacts = {
  workspaceId: 'w1',
  agents: [
    agentFacts({
      prs: [
        { url: 'https://github.com/o/r/pull/12', number: 12, state: 'open', checks: 'passing' },
        { url: 'https://github.com/o/r/pull/9', number: 9, state: 'merged', checks: 'passing' },
      ],
    }),
    agentFacts({ id: 'w1:t2', orchestratorId: 'w1:t2', name: 'Billing fix', prs: [{ url: 'https://github.com/o/r/pull/12', number: 12, state: 'open', checks: 'passing' }] }),
  ],
  requests: [],
};

interface Spy {
  sent: { session: string; prompt: string }[];
  agentMessages: { workspaceId: string; text: string }[];
  prompts: { id: string; answer: PendingPromptAnswer }[];
  decisions: { id: string; decision: OutcomeDecisionKind; note: string | null }[];
  logs: string[];
  mints: { apiKey: string; instructions: string }[];
}

function fakeProvider(spy: Spy, fail: Error | null = null): VoiceProvider {
  return {
    id: 'openai',
    model: REALTIME_MODEL,
    voice: REALTIME_VOICE,
    url: `wss://api.openai.com/v1/realtime?model=${REALTIME_MODEL}`,
    async mint(input) {
      spy.mints.push({ apiKey: input.apiKey, instructions: input.instructions });
      if (fail) throw fail;
      return { clientSecret: SECRET, expiresAt: 1_000_000 + SECRET_TTL_SEC * 1000 };
    },
  };
}

function setup(opts: { key?: string | null; provider?: (spy: Spy) => VoiceProvider; clock?: { t: number }; failSend?: boolean; cap?: number } = {}) {
  const spy: Spy = { sent: [], agentMessages: [], prompts: [], decisions: [], logs: [], mints: [] };
  const clock = opts.clock ?? { t: 1_000_000 };
  const deps: CallDeps = {
    workspace: (id) => (id === 'w1' ? { id: 'w1', name: 'shephrd' } : null),
    sessions: () => SESSIONS,
    facts: async () => FACTS,
    attention: () => CARDS,
    readSession: async (pane, n) => `USER: hi\n\nASSISTANT: working on ${pane} (${n})`,
    sendToSession: async (o, prompt) => {
      if (opts.failSend) throw new Error('herdr socket closed');
      spy.sent.push({ session: o.id, prompt });
    },
    messageWorkspaceAgent: (workspaceId, text) => {
      spy.agentMessages.push({ workspaceId, text });
    },
    answerPrompt: async (id, answer) => {
      spy.prompts.push({ id, answer });
    },
    decide: async (id, decision, note) => {
      spy.decisions.push({ id, decision, note });
    },
    apiKey: () => (opts.key === undefined ? KEY : opts.key),
    provider: (opts.provider ?? ((s) => fakeProvider(s)))(spy),
    now: () => clock.t,
    // Never the real env file in tests.
    dailyCapUsd: () => opts.cap ?? DEFAULT_DAILY_CAP_USD,
    log: (l) => spy.logs.push(l),
  };
  return { calls: new Calls(deps), deps, spy, clock };
}

const run = (deps: CallDeps, name: string, args: Record<string, unknown>) => runTool(deps, { workspaceId: 'w1', name, args, now: 5 });

// ---- the OpenAI mint -------------------------------------------------------------------------------------------

describe('calls: OpenAI client secret mint', () => {
  it('posts the session config with the key in the header only, and returns the ek_ secret and its expiry in ms', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchMock = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ value: SECRET, expires_at: 1_800_000_000, session: { type: 'realtime' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = openaiProvider({ fetch: fetchMock, baseUrl: 'https://api.openai.com' });
    const out = await p.mint({ apiKey: KEY, instructions: 'Be brief.', tools: CALL_TOOLS });
    assert.deepEqual(out, { clientSecret: SECRET, expiresAt: 1_800_000_000_000 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, 'https://api.openai.com/v1/realtime/client_secrets');
    assert.equal(seen[0]!.init.method, 'POST');
    assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
    const body = JSON.parse(String(seen[0]!.init.body));
    assert.ok(!String(seen[0]!.init.body).includes(KEY), 'the key is never in the body');
    assert.deepEqual(body.expires_after, { anchor: 'created_at', seconds: 600 });
    assert.ok(body.expires_after.seconds <= 600, 'a short-lived secret');
    assert.equal(body.session.type, 'realtime');
    assert.equal(body.session.model, 'gpt-realtime-2.1');
    assert.equal(body.session.instructions, 'Be brief.');
    assert.equal(body.session.audio.output.voice, 'marin');
    assert.deepEqual(body.session.audio.input.format, { type: 'audio/pcm', rate: 24000 });
    assert.deepEqual(body.session.audio.output.format, { type: 'audio/pcm', rate: 24000 });
    assert.equal(body.session.audio.input.turn_detection.type, 'semantic_vad');
    assert.equal(body.session.audio.input.transcription.model, 'gpt-4o-mini-transcribe');
    assert.deepEqual(
      body.session.tools.map((t: { name: string }) => t.name),
      ['project_state', 'read_session', 'send_to_session', 'answer_card', 'ask_workspace_agent'],
    );
    assert.ok(body.session.tools.every((t: { type: string; parameters: { type: string } }) => t.type === 'function' && t.parameters.type === 'object'));
    assert.equal(p.url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1');
  });

  it('merge_pr and close_session are not tools on a call; every write takes confirmed', () => {
    const names = CALL_TOOLS.map((t) => t.name);
    assert.ok(!names.includes('merge_pr') && !names.includes('close_session'));
    for (const name of ['send_to_session', 'answer_card', 'ask_workspace_agent']) {
      const t = CALL_TOOLS.find((x) => x.name === name)!;
      assert.ok((t.parameters.required as string[]).includes('confirmed'), `${name} requires confirmed`);
    }
    const body = mintBody('x', CALL_TOOLS);
    assert.equal(body.session.tools.length, 5);
  });

  it('a refusal that echoes the key becomes a ProviderError without it', async () => {
    const fetchMock = (async () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}.` } }), { status: 401, statusText: 'Unauthorized' })) as unknown as typeof fetch;
    const p = openaiProvider({ fetch: fetchMock });
    await assert.rejects(p.mint({ apiKey: KEY, instructions: '', tools: [] }), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.status, 401);
      assert.match(err.message, /OpenAI refused the call \(401\): Incorrect API key provided/);
      assert.ok(!err.message.includes(KEY));
      return true;
    });
  });

  it('a network failure, a non-JSON answer and a missing secret are provider errors', async () => {
    const boom = (async () => {
      throw new Error(`connect ECONNREFUSED (key ${KEY})`);
    }) as unknown as typeof fetch;
    await assert.rejects(openaiProvider({ fetch: boom }).mint({ apiKey: KEY, instructions: '', tools: [] }), (e: Error) => e instanceof ProviderError && !e.message.includes(KEY) && /Couldn't reach OpenAI/.test(e.message));
    const html = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(openaiProvider({ fetch: html }).mint({ apiKey: KEY, instructions: '', tools: [] }), ProviderError);
    const empty = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(openaiProvider({ fetch: empty }).mint({ apiKey: KEY, instructions: '', tools: [] }), /without a client secret/);
  });

  it('OPENAI_API_KEY: the server env wins, then ~/.shephrd/.env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-env-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, `# keys\nexport OPENAI_API_KEY="from-file-${KEY}"\nOTHER=1\n`);
    assert.equal(openaiKey({ SHEPHRD_ENV_FILE: file }), `from-file-${KEY}`);
    assert.equal(openaiKey({ SHEPHRD_ENV_FILE: file, OPENAI_API_KEY: 'from-env' }), 'from-env');
    assert.equal(openaiKey({ SHEPHRD_ENV_FILE: path.join(dir, 'missing.env') }), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the client secret survives the router\'s render-side redaction', () => {
    assert.equal(redactDeep({ clientSecret: SECRET }).clientSecret, SECRET);
  });
});

// ---- starting a call -------------------------------------------------------------------------------------------

describe('calls: start, get', () => {
  it('no key → 503 no-key; unknown Workspace → 404; nothing is minted', async () => {
    const { calls, spy } = setup({ key: null });
    await assert.rejects(calls.start('w1'), (e: { status: number; code: string }) => e.status === 503 && e.code === 'no-key');
    await assert.rejects(calls.start('nope'), (e: { status: number; code: string }) => e.status === 404 && e.code === 'not-found');
    await assert.rejects(calls.start(42), (e: { code: string }) => e.code === 'not-found');
    assert.equal(spy.mints.length, 0);
  });

  it('a provider failure → 502 provider-error, its message scrubbed of the key', async () => {
    const { calls, spy } = setup({ provider: (s) => fakeProvider(s, new ProviderError(`OpenAI refused the call (401): bad key ${KEY}`, 401)) });
    await assert.rejects(calls.start('w1'), (e: { status: number; code: string; message: string }) => e.status === 502 && e.code === 'provider-error' && !e.message.includes(KEY));
    assert.ok(spy.logs.every((l) => !l.includes(KEY)));
  });

  it('returns the session with its one-time secret, the rail, the cap; GET leaves the secret out', async () => {
    const { calls, spy } = setup();
    const s = await calls.start('w1');
    assert.match(s.id, /^call_[0-9a-f]{8}$/);
    assert.equal(s.clientSecret, SECRET);
    assert.equal(s.provider, 'openai');
    assert.equal(s.model, 'gpt-realtime-2.1');
    assert.equal(s.voice, 'marin');
    assert.equal(s.workspaceName, 'shephrd');
    assert.equal(s.maxDurationSec, 1800);
    assert.equal(s.startedAt, 1_000_000);
    assert.equal(s.url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1');
    assert.deepEqual(
      s.rail.needsYou.map((i) => i.id),
      CARDS.map((c) => c.id),
    );
    assert.deepEqual(s.rail.needsYou[0], { id: 'prompt:p1', title: 'Billing fix: Which approach?', detail: 'Billing fix asks how to retry failed charges.' });
    assert.deepEqual(
      s.rail.prs.map((p) => p.number),
      [12],
      'open PRs only, once each',
    );
    assert.equal(spy.mints[0]!.apiKey, KEY);
    const got = calls.get(s.id);
    assert.ok(!('clientSecret' in got));
    assert.equal(got.id, s.id);
    assert.throws(() => calls.get('call_00000000'), (e: { status: number }) => e.status === 404);
  });

  it('the instructions carry the confirm rule, the facts, the cards and the Sessions, so the first answer needs no tool', () => {
    const text = callInstructions({ workspaceName: 'shephrd', facts: FACTS, cards: CARDS, sessions: SESSIONS, now: 0 });
    assert.match(text, /voice call/);
    assert.match(text, /confirmed: true/);
    assert.match(text, /wait for the user to clearly say yes/);
    assert.match(text, /ask_workspace_agent/);
    assert.match(text, /\[prompt:p1\]/);
    assert.match(text, /Queue retries \/ Retry inline/);
    assert.match(text, /"Share links" \[w1:t1\]/);
    assert.match(text, /Staging links/, 'the standup facts');
    assert.match(text, /merging is not available on a call/);
  });

  it('a failing fact source still starts the call', async () => {
    const { calls, deps } = setup();
    deps.facts = async () => {
      throw new Error('gh down');
    };
    const s = await calls.start('w1');
    assert.deepEqual(s.rail.prs, []);
  });
});

// ---- tools -----------------------------------------------------------------------------------------------------

describe('calls: tools', () => {
  it('writes refuse without confirmed: true, and do nothing', async () => {
    const { deps, spy } = setup();
    for (const [name, args] of [
      ['send_to_session', { session: 'Share links', message: 'rebase on main' }],
      ['send_to_session', { session: 'Share links', message: 'rebase on main', confirmed: 'yes' }],
      ['answer_card', { card: 'prompt:p1', choice: 'Queue retries', confirmed: false }],
      ['ask_workspace_agent', { request: 'spawn a Session for dark mode' }],
    ] as const) {
      const r = await run(deps, name, args);
      assert.match(r.output, /^Not done: .*read the exact action back/, name);
      assert.equal(r.action, undefined);
    }
    assert.deepEqual([spy.sent, spy.prompts, spy.agentMessages], [[], [], []]);
  });

  it('send_to_session: confirmed, to the Session the words name, with a rail action', async () => {
    const { deps, spy } = setup();
    const r = await run(deps, 'send_to_session', { session: 'share links', message: 'rebase on main', confirmed: true });
    assert.deepEqual(spy.sent, [{ session: 'w1:t1', prompt: 'rebase on main' }]);
    assert.match(r.output, /^Sent to "Share links"/);
    assert.equal(r.action?.label, 'Sent to Share links: rebase on main');
    assert.equal(r.action?.status, 'done');
    // Loose speech: "billing" names one Session.
    await run(deps, 'send_to_session', { session: 'billing', message: 'retry', confirmed: true });
    assert.equal(spy.sent[1]!.session, 'w1:t2');
    const miss = await run(deps, 'send_to_session', { session: 'search', message: 'x', confirmed: true });
    assert.match(miss.output, /No Session matches "search"/);
    assert.equal(spy.sent.length, 2);
  });

  it('a failing write is an output and a failed action, never a throw', async () => {
    const { deps } = setup({ failSend: true });
    const r = await run(deps, 'send_to_session', { session: 'w1:t1', message: 'x', confirmed: true });
    assert.match(r.output, /^Failed: herdr socket closed/);
    assert.equal(r.action?.status, 'failed');
  });

  it('answer_card: a hook-held prompt by choice label or number, never "always allow"', async () => {
    const { deps, spy } = setup();
    const a = await run(deps, 'answer_card', { card: 'prompt:p1', choice: 'retry inline', confirmed: true });
    assert.deepEqual(spy.prompts.at(-1), { id: 'p1', answer: { answers: [{ choices: [2] }] } });
    assert.equal(a.action?.status, 'done');
    await run(deps, 'answer_card', { card: 'prompt:p1', choice: '1', confirmed: true });
    assert.deepEqual(spy.prompts.at(-1)!.answer, { answers: [{ choices: [1] }] });
    await run(deps, 'answer_card', { card: 'prompt:p1', note: 'Use the queue, but cap at 3', confirmed: true });
    assert.deepEqual(spy.prompts.at(-1)!.answer, { answers: [{ text: 'Use the queue, but cap at 3' }] });
    const always = await run(deps, 'answer_card', { card: 'prompt:p2', choice: "Yes, and don't ask again", confirmed: true });
    assert.match(always.output, /Always allow/);
    await run(deps, 'answer_card', { card: 'prompt:p2', choice: 'Yes', confirmed: true });
    assert.deepEqual(spy.prompts.at(-1), { id: 'p2', answer: { answers: [{ choices: [1] }] } });
    assert.equal(spy.prompts.length, 4);
  });

  it('answer_card: an outcome decision the card offers, and a chat decision as its chat reply', async () => {
    const { deps, spy } = setup();
    await run(deps, 'answer_card', { card: 'outcome:req_1', decision: 'request-changes', note: 'split wave 2', confirmed: true });
    assert.deepEqual(spy.decisions, [{ id: 'outcome:req_1', decision: 'request-changes', note: 'split wave 2' }]);
    const bad = await run(deps, 'answer_card', { card: 'outcome:req_1', decision: 'retry', confirmed: true });
    assert.match(bad.output, /takes a decision: decisions: approve \/ request-changes/);
    await run(deps, 'answer_card', { card: 'ask:req_2', choice: 'not now', confirmed: true });
    assert.deepEqual(spy.agentMessages, [{ workspaceId: 'w1', text: 'Re: Merge PR 12 now? (approval ask:req_2) — Not now' }]);
  });

  it('answer_card: a PR card cannot be merged on a call; an unknown card lists the open ones', async () => {
    const { deps, spy } = setup();
    const pr = await run(deps, 'answer_card', { card: 'pr:https://github.com/o/r/pull/12', choice: 'merge', confirmed: true });
    assert.match(pr.output, /can't be answered on a call .*merging is not available/);
    const miss = await run(deps, 'answer_card', { card: 'nope', confirmed: true });
    assert.match(miss.output, /No open card "nope"/);
    assert.deepEqual([spy.prompts, spy.decisions, spy.agentMessages], [[], [], []]);
  });

  it('ask_workspace_agent: confirmed, into the Workspace agent chat', async () => {
    const { deps, spy } = setup();
    const r = await run(deps, 'ask_workspace_agent', { request: 'Start a Session for dark mode', confirmed: true });
    assert.deepEqual(spy.agentMessages, [{ workspaceId: 'w1', text: '(From my voice call) Start a Session for dark mode' }]);
    assert.equal(r.action?.label, 'Asked the Workspace agent: Start a Session for dark mode');
  });

  it('merge_pr / close_session are refused as unknown tools; reads need no confirm', async () => {
    const { deps } = setup();
    assert.match((await run(deps, 'merge_pr', { pr: '12', confirmed: true })).output, /There is no tool "merge_pr"/);
    assert.match((await run(deps, 'close_session', { session: 'w1:t1', confirmed: true })).output, /There is no tool "close_session"/);
    const read = await run(deps, 'read_session', { session: 'Billing fix', messages: 500 });
    assert.match(read.output, /"Billing fix" \(blocked\)/);
    assert.match(read.output, /working on w1:t2:p1 \(60\)/, 'messages clamped to 60, its Lead pane');
    const state = await run(deps, 'project_state', {});
    assert.match(state.output, /## Needs the user/);
    assert.match(state.output, /PR 12 open, checks passing/);
    assert.ok(!/PR 9/.test(state.output.split('## Detail')[0]!), 'merged PRs are not open PRs');
  });
});

// ---- the routes end to end, the cap, the end summary, and the key never leaving ----------------------------------

describe('calls: routes', () => {
  const clock = { t: 1_000_000 };
  const { calls, spy } = setup({ clock });
  const app = express();
  app.use(express.json());
  app.use(redactJsonBodies);
  app.use('/api', callsRouter(calls));
  let server: http.Server;
  let port: number;
  const bodies: string[] = [];

  const req = (method: string, p: string, body?: unknown) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          bodies.push(text);
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} });
        });
      });
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });

  before(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as { port: number }).port;
  });
  after(() => server.close());

  let id = '';
  it('POST /calls → 201 with the secret; 404 for an unknown Workspace', async () => {
    const r = await req('POST', '/api/calls', { workspaceId: 'w1' });
    assert.equal(r.status, 201);
    const s = r.json as unknown as CallSession;
    assert.equal(s.clientSecret, SECRET);
    id = s.id;
    const miss = await req('POST', '/api/calls', { workspaceId: 'nope' });
    assert.equal(miss.status, 404);
    assert.deepEqual(miss.json, { error: 'not-found', message: 'No such Workspace.' });
  });

  it('GET /calls/:id leaves the secret out; 404 unknown', async () => {
    const r = await req('GET', `/api/calls/${id}`);
    assert.equal(r.status, 200);
    assert.ok(!('clientSecret' in r.json));
    assert.equal(r.json.maxDurationSec, MAX_CALL_SEC);
    assert.equal((await req('GET', '/api/calls/call_ffffffff')).status, 404);
  });

  it('POST /calls/:id/tool: always 200 with an output, bad JSON included', async () => {
    const ok = await req('POST', `/api/calls/${id}/tool`, { callId: 'fc_1', name: 'send_to_session', arguments: JSON.stringify({ session: 'Share links', message: 'rebase on main', confirmed: true }) });
    assert.equal(ok.status, 200);
    assert.equal((ok.json.action as { label: string }).label, 'Sent to Share links: rebase on main');
    const bad = await req('POST', `/api/calls/${id}/tool`, { callId: 'fc_2', name: 'read_session', arguments: '{not json' });
    assert.equal(bad.status, 200);
    assert.match(String(bad.json.output), /Couldn't read the arguments/);
    assert.equal((await req('POST', '/api/calls/call_ffffffff/tool', { callId: 'x', name: 'project_state', arguments: '{}' })).status, 404);
  });

  it('after the 30-minute cap a tool answers 410 expired', async () => {
    clock.t = 1_000_000 + MAX_CALL_SEC * 1000 + 61_000;
    const r = await req('POST', `/api/calls/${id}/tool`, { callId: 'fc_3', name: 'project_state', arguments: '{}' });
    assert.equal(r.status, 410);
    assert.equal(r.json.error, 'expired');
  });

  it('POST /calls/:id/end posts the summary into the Workspace agent chat once, and logs one usage line', async () => {
    const r = await req('POST', `/api/calls/${id}/end`, {
      reason: 'timeout',
      transcript: [
        { who: 'user', text: "What's blocked?", at: 1 },
        { who: 'agent', text: 'Billing fix is waiting on you.', at: 2 },
        { who: 'user', text: 'Tell share links to rebase on main.', at: 3 },
        { who: 'system', text: 'ignored', at: 4 },
      ],
    });
    assert.deepEqual(r.json, { ended: true, summaryPosted: true });
    const posted = spy.agentMessages.at(-1)!;
    assert.equal(posted.workspaceId, 'w1');
    assert.match(posted.text, /^Summary of my voice call with you just now \(31m01s, hit the 30-minute cap\)/);
    assert.match(posted.text, /✓ Sent to Share links: rebase on main/);
    assert.match(posted.text, /"Tell share links to rebase on main\."/);
    assert.ok(!posted.text.includes('ignored'));
    const usage = spy.logs.filter((l) => l.includes(`${id} ended`));
    assert.equal(usage.length, 1);
    assert.match(usage[0]!, /ended \(timeout\) after 31m01s · 2 tool calls · 1 action · workspace w1/);
    assert.deepEqual((await req('POST', `/api/calls/${id}/end`, { transcript: [] })).json, { ended: true, summaryPosted: false }, 'a second end is a no-op');
    assert.equal(spy.agentMessages.length, 1);
  });

  it('a call nobody ended is dropped later, with its usage line', async () => {
    clock.t = 2_000_000_000;
    const s = await calls.start('w1');
    clock.t += MAX_CALL_SEC * 1000 + 31 * 60_000;
    calls.prune();
    assert.ok(spy.logs.some((l) => l.includes(`${s.id} ended (abandoned) after 30m00s`)));
    assert.throws(() => calls.get(s.id), (e: { status: number }) => e.status === 404);
  });

  it('an empty call posts no summary', () => {
    assert.equal(callSummary({ durationMs: 1000, reason: 'user', transcript: [{ who: 'agent', text: 'Hi', at: 0 }], actions: [] }), null);
  });

  it('the API key never appears in any response body or log line', async () => {
    // A failing mint that echoes the key, through the route.
    const failing = setup({ provider: (s) => fakeProvider(s, new Error(`fetch failed: Authorization: Bearer ${KEY}`)) });
    const app2 = express();
    app2.use(express.json());
    app2.use('/api', callsRouter(failing.calls));
    const s2 = app2.listen(0, '127.0.0.1');
    await new Promise((r) => s2.once('listening', r));
    const p2 = (s2.address() as { port: number }).port;
    const text = await new Promise<string>((resolve) => {
      const data = JSON.stringify({ workspaceId: 'w1' });
      const r = http.request({ host: '127.0.0.1', port: p2, method: 'POST', path: '/api/calls', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve(`${res.statusCode} ${t}`));
      });
      r.write(data);
      r.end();
    });
    s2.close();
    assert.match(text, /^502 .*provider-error/);
    const all = [...bodies, text, ...spy.logs, ...failing.spy.logs, JSON.stringify(spy.agentMessages)].join('\n');
    assert.ok(all.length > 0);
    assert.ok(!all.includes(KEY), 'the fake key leaked');
    assert.ok(spy.mints.every((m) => !m.instructions.includes(KEY)), 'nor into the instructions');
  });
});

// ---- the opening topic and the daily spend cap -------------------------------------------------------------------

describe('calls: opening topic', () => {
  it('a topic goes into the instructions; none leaves them as before', async () => {
    const { calls, spy } = setup();
    await calls.start('w1', 'Billing fix: Which approach?');
    assert.match(spy.mints[0]!.instructions, /The user called about: Billing fix: Which approach\?\. Start there/);
    await calls.start('w1');
    assert.ok(!/called about/.test(spy.mints[1]!.instructions));
    await calls.start('w1', '   ');
    assert.ok(!/called about/.test(spy.mints[2]!.instructions), 'a blank topic is no topic');
  });

  it('a topic is one bounded, redacted line; non-strings are ignored', () => {
    assert.equal(cleanTopic('  Deploy\n failed  twice '), 'Deploy failed twice');
    assert.equal(cleanTopic(42), null);
    assert.equal(cleanTopic(undefined), null);
    assert.ok(cleanTopic('x'.repeat(1000))!.length <= 300);
  });
});

describe('calls: daily spend cap', () => {
  it('the estimate is length × the per-minute rate; the cap reads SHEPHRD_CALL_DAILY_CAP_USD, else $5', () => {
    assert.equal(callCostUsd(10 * 60_000), 10 * CALL_USD_PER_MIN);
    assert.equal(callCostUsd(-5), 0);
    const noFile = { SHEPHRD_ENV_FILE: path.join(os.tmpdir(), 'shephrd-no-such-env-file') };
    assert.equal(dailyCapUsd({ ...noFile }), 5);
    assert.equal(dailyCapUsd({ ...noFile, SHEPHRD_CALL_DAILY_CAP_USD: '2.5' }), 2.5);
    assert.equal(dailyCapUsd({ ...noFile, SHEPHRD_CALL_DAILY_CAP_USD: 'lots' }), 5);
    assert.equal(dailyCapUsd({ ...noFile, SHEPHRD_CALL_DAILY_CAP_USD: '-1' }), 5);
  });

  it('past the cap POST /calls refuses with 429 budget and a plain message, before minting', async () => {
    // $1 cap: 12.5 min at $0.08/min. Local noon, so the day doesn't roll over mid-test.
    const noon = new Date(2026, 10, 24, 12).getTime();
    const clock = { t: noon };
    const { calls, spy } = setup({ clock, cap: 1 });
    const a = await calls.start('w1');
    clock.t += 10 * 60_000;
    await calls.end(a.id, { transcript: [{ who: 'user', text: 'hi', at: 1 }] });
    assert.ok(Math.abs(calls.spentToday() - 0.8) < 1e-9);
    assert.match(spy.agentMessages.at(-1)!.text, /Estimated cost: \$0\.80\./, 'the summary carries the cost');
    assert.ok(spy.logs.some((l) => l.includes(`${a.id} ended`) && l.endsWith('~$0.80')), 'and the usage line');
    // An open call counts as it runs.
    const b = await calls.start('w1');
    clock.t += 3 * 60_000;
    const mints = spy.mints.length;
    await assert.rejects(
      calls.start('w1'),
      (e: { status: number; code: string; message: string }) => e.status === 429 && e.code === 'budget' && /Today's call budget is used up \(about \$1\.04 of \$1\.00\)/.test(e.message),
    );
    assert.equal(spy.mints.length, mints, 'nothing minted');
    await calls.end(b.id, { transcript: [] });
    await assert.rejects(calls.start('w1'), (e: { code: string }) => e.code === 'budget');
    // The next local day starts from zero.
    clock.t = new Date(2026, 10, 25, 9).getTime();
    assert.equal(calls.spentToday(), 0);
    await calls.start('w1');
  });

  it('a call is billed at most its 30-minute cap; the route answers 429 budget', async () => {
    const clock = { t: new Date(2026, 10, 24, 8).getTime() };
    const { calls } = setup({ clock, cap: 2 });
    const a = await calls.start('w1');
    clock.t += 50 * 60_000; // past its cap, before it is dropped
    await calls.end(a.id, { transcript: [] });
    assert.ok(Math.abs(calls.spentToday() - 30 * CALL_USD_PER_MIN) < 1e-9);
    assert.equal(dayKey(clock.t), '2026-11-24');
    const app = express();
    app.use(express.json());
    app.use('/api', callsRouter(calls));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/calls`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId: 'w1', topic: 'x' }) });
    srv.close();
    assert.equal(res.status, 429);
    const body = (await res.json()) as { error: string; message: string };
    assert.equal(body.error, 'budget');
    assert.match(body.message, /SHEPHRD_CALL_DAILY_CAP_USD/);
  });
});

// ---- resume after a dropped socket (#115) ---------------------------------------------------------------------------

describe('calls: resume', () => {
  const said = [
    { who: 'user', text: "What's blocked?", at: 1 },
    { who: 'agent', text: 'Billing fix is waiting on you to pick a plan.', at: 2 },
    { who: 'user', text: 'Tell share links to rebase on main.', at: 3 },
  ];

  it('mints a fresh secret for the same call, seeded with the transcript and the actions so far, same tools', async () => {
    const clock = { t: 1_000_000 };
    const { calls, spy } = setup({ clock });
    const s = await calls.start('w1');
    await calls.tool(s.id, { callId: 'fc_1', name: 'send_to_session', arguments: JSON.stringify({ session: 'Share links', message: 'rebase on main', confirmed: true }) });
    clock.t += 90_000;
    const r = await calls.resume(s.id, { transcript: [...said, { who: 'system', text: 'ignored', at: 4 }] as never });
    assert.equal(r.id, s.id, 'the same call');
    assert.equal(r.startedAt, s.startedAt, 'the cap still counts from the first start');
    assert.equal(r.maxDurationSec, MAX_CALL_SEC);
    assert.equal(r.clientSecret, SECRET);
    assert.equal(spy.mints.length, 2);
    const seeded = spy.mints[1]!.instructions;
    assert.equal(spy.mints[1]!.apiKey, KEY);
    assert.match(seeded, /# The call so far/);
    assert.match(seeded, /Don't greet the user or start over/);
    assert.match(seeded, /User: Tell share links to rebase on main\./);
    assert.match(seeded, /You: Billing fix is waiting on you/);
    assert.match(seeded, /done: Sent to Share links: rebase on main/, 'the model must not redo a write');
    assert.ok(!seeded.includes('ignored'));
    assert.ok(!spy.mints[0]!.instructions.includes('# The call so far'), 'a fresh call has no "so far"');
    // The call goes on: tools still run, and GET still leaves the secret out.
    assert.ok(!('clientSecret' in calls.get(s.id)));
    assert.ok(spy.logs.some((l) => l.includes(`${s.id} resumed after a dropped connection (1m30s in)`)));
    assert.ok(spy.logs.every((l) => !l.includes(SECRET)), 'the secret is never logged');
  });

  it('an ended call, one past its cap, or an unknown one is refused; nothing is minted', async () => {
    const clock = { t: 1_000_000 };
    const { calls, spy } = setup({ clock });
    const a = await calls.start('w1');
    await calls.end(a.id, { transcript: [] });
    await assert.rejects(calls.resume(a.id, { transcript: [] }), (e: { status: number; code: string }) => e.status === 410 && e.code === 'expired');
    const b = await calls.start('w1');
    clock.t += MAX_CALL_SEC * 1000;
    await assert.rejects(calls.resume(b.id, { transcript: [] }), (e: { status: number }) => e.status === 410);
    await assert.rejects(calls.resume('call_ffffffff', { transcript: [] }), (e: { status: number }) => e.status === 404);
    assert.equal(spy.mints.length, 2, 'only the two starts minted');
  });

  it('no key → 503; a provider failure → 502 scrubbed of the key', async () => {
    let key: string | null = KEY;
    let fail: Error | null = null;
    const { calls, deps } = setup({
      provider: (s) => {
        const p = fakeProvider(s);
        return { ...p, mint: async (input) => (fail ? Promise.reject(fail) : p.mint(input)) };
      },
    });
    deps.apiKey = () => key;
    const s = await calls.start('w1');
    key = null;
    await assert.rejects(calls.resume(s.id, { transcript: [] }), (e: { status: number; code: string }) => e.status === 503 && e.code === 'no-key');
    key = KEY;
    fail = new ProviderError(`OpenAI refused the call (500): ${KEY}`, 500);
    await assert.rejects(calls.resume(s.id, { transcript: [] }), (e: { status: number; message: string }) => e.status === 502 && !e.message.includes(KEY));
    // A refused resume leaves the call usable: a later one works.
    fail = null;
    assert.equal((await calls.resume(s.id, { transcript: [] })).clientSecret, SECRET);
  });

  it('keeps the call\'s topic (without "start there") and is never refused for budget; its minutes still count', async () => {
    const clock = { t: 1_000_000 };
    const { calls, spy } = setup({ clock, cap: 1 });
    const s = await calls.start('w1', 'Approve the Share links PR merge');
    // 13 minutes in: $1.04 of a $1.00 cap. A new call is refused, the open one's resume is not.
    clock.t += 13 * 60_000;
    await assert.rejects(calls.start('w1'), (e: { code: string }) => e.code === 'budget');
    const r = await calls.resume(s.id, { transcript: said as never });
    assert.equal(r.id, s.id);
    const seeded = spy.mints.at(-1)!.instructions;
    assert.match(seeded, /The user called about: Approve the Share links PR merge\./);
    assert.ok(!/Approve the Share links PR merge\. Start there/.test(seeded), 'a resumed call doesn\'t open on the topic again');
    assert.match(spy.mints[0]!.instructions, /Start there/);
    // The call's cost runs from its first start, across the resume, to its end.
    clock.t += 2 * 60_000;
    assert.ok(Math.abs(calls.spentToday() - callCostUsd(15 * 60_000)) < 1e-9);
    await calls.end(s.id, { transcript: said as never });
    assert.ok(Math.abs(calls.spentToday() - callCostUsd(15 * 60_000)) < 1e-9, 'billed once, for the whole call');
    assert.ok(spy.logs.some((l) => l.includes(`${s.id} ended (user) after 15m00s`)));
  });

  it('the seed keeps the most recent lines when the call is long', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ who: (i % 2 ? 'agent' : 'user') as 'user' | 'agent', text: `line ${i} ${'x'.repeat(100)}`, at: i }));
    const text = callInstructions({ workspaceName: 'shephrd', facts: FACTS, cards: [], sessions: [], now: 0, transcript: many });
    assert.match(text, /line 199 /);
    assert.ok(!text.includes('line 0 '), 'the oldest lines go first');
  });

  it('POST /calls/:id/resume over the router: 200 with the secret, 410 after the end', async () => {
    const { calls } = setup();
    const app = express();
    app.use(express.json());
    app.use(redactJsonBodies);
    app.use('/api', callsRouter(calls));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as { port: number }).port;
    const post = (p: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, unknown> }));
    try {
      const s = (await post('/api/calls', { workspaceId: 'w1' })).json as unknown as CallSession;
      const r = await post(`/api/calls/${s.id}/resume`, { transcript: said });
      assert.equal(r.status, 200);
      assert.equal(r.json.id, s.id);
      assert.equal(r.json.clientSecret, SECRET);
      await post(`/api/calls/${s.id}/end`, { transcript: said });
      const gone = await post(`/api/calls/${s.id}/resume`, { transcript: said });
      assert.equal(gone.status, 410);
      assert.equal(gone.json.error, 'expired');
      assert.equal((await post('/api/calls/call_ffffffff/resume', { transcript: [] })).status, 404);
    } finally {
      server.close();
    }
  });
});
