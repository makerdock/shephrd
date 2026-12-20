import type { RouteCommand, RouteDecision, WorkKind } from '@shephrd/shared';

export type { RouteCommand, RouteDecision } from '@shephrd/shared';

/**
 * The intake router's brain: one decision-model call per user message, before anything is spawned. Where the Workspace
 * agent's LLM turn costs seconds and output tokens, a SystemOne decision model answers typed questions in ~200 ms with
 * output free, so routing can happen on every message without slowing intake down.
 *
 * The wire format is the OpenAI-compatible Decisions API on Vercel AI Gateway (`POST /v1/decisions`): one key
 * (`AI_GATEWAY_API_KEY`) reaches every decision model on the gateway (Jev, SubQ Snap, OpenAI's own). The model is
 * `SHEPHRD_DECISION_MODEL` (default `typesafe-ai/jev`).
 *
 * Never throws and never blocks intake: a missing key, a timeout (`ROUTE_TIMEOUT_MS`), a network or parse failure all
 * resolve to null, and the caller then forwards the message to the Workspace agent exactly as before the router
 * existed. A low-confidence answer is treated the same way (`MIN_CONFIDENCE`): the router only ever *adds* direct
 * spawns on top of the status quo, it never replaces the agent's judgment with a coin flip.
 *
 * The questions mirror the harness the user calibrated (quick-harness):
 *
 * - `command` (choice): what intake should do — spawn a local worker, a cloud worker, a researcher first, answer a
 *   status question, or forward to the Workspace agent (a reply in an ongoing conversation, a decision on a card,
 *   small talk, anything ambiguous).
 * - `kind` (choice): feature or bug, for the spawn.
 * - `needs_research` (predicate): the request can't be executed well without gathering context first.
 * - `complexity` (score 0–2): trivial / moderate / high, recorded for the ledger and future threshold tuning.
 */

/** The decision model the router calls; override with `SHEPHRD_DECISION_MODEL`. */
export const decisionModel = (): string => process.env.SHEPHRD_DECISION_MODEL ?? 'typesafe-ai/jev';

/** The longest intake waits for routing; a slow call forwards to the Workspace agent instead. */
export const ROUTE_TIMEOUT_MS = Number(process.env.SHEPHRD_ROUTE_TIMEOUT_MS) || 5000;

/** Below this confidence on `command` the router keeps its hands off and the Workspace agent decides. */
export const MIN_CONFIDENCE = 0.55;

/**
 * The higher bar for `forward_to_session`: a misdirected message contaminates a working Session's context, where a
 * mis-spawn only costs a fresh tab. Below it the message goes to the Workspace agent exactly as before.
 */
export const FORWARD_MIN_CONFIDENCE = 0.7;

/** `SHEPHRD_INTAKE_ROUTER=0` turns the router off entirely, key or no key. */
export function routerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SHEPHRD_INTAKE_ROUTER !== '0' && Boolean(env.AI_GATEWAY_API_KEY);
}

/** One live Session as the fleet context sees it: compact, and keyed by id because names are not unique. */
export interface FleetContextSession {
  id: string;
  name: string;
  kind: string | null;
  status: string;
  branch: string | null;
}

export interface RouteInput {
  /** The user's message, verbatim. */
  text: string;
  /** One line per live Session in the Workspace (title + state), so the router can tell a new ask from a reply. */
  sessionLines?: string[];
  /** The Workspace's live Sessions from the session-state projection: the forward target menu. */
  fleet?: FleetContextSession[];
}

const COMMAND_DESCRIPTIONS: Record<RouteCommand, string> = {
  worker_local: 'Simple, well-scoped change or fix a worker can start on directly right now, on this machine (uses local files, the simulator, local services, or uncommitted work)',
  worker_cloud: 'Simple, well-scoped change or fix a worker can start on directly right now, suited to a cloud box (long-running, heavy, or parallel work in a clean checkout)',
  spawn_researcher: 'Context is missing or the task is non-trivial, multi-part or ambiguous: a researcher or planner must investigate before any work starts',
  check_status: 'A question about existing work, workers, PRs or past events: answer from evidence, spawn nothing',
  forward_to_session: 'The message is meant for one specific live session — an instruction or reply for the work it is already doing (e.g. "tell the auth session to use PKCE"). Choose only when one session is clearly the target; it is delivered into that session directly',
  forward: 'Anything else: a reply in the ongoing conversation, an answer to a pending question, small talk, an approval or decision, or too ambiguous to route',
};

const KIND_DESCRIPTIONS: Record<WorkKind, string> = {
  feature: 'A new capability, change or improvement: something should work differently or exist that does not',
  bug: 'Something existing is broken, wrong, slow or crashing and should be fixed',
};

/** The sentinel `target_session` answer: no live session is the message's target (or the command isn't a forward). */
export const NO_TARGET = 'none';

/**
 * The questions, in the OpenAI-compatible decisions shape (array of named typed questions). `target_session` is the
 * forward's follow-up: its choices are built from the fleet context, one per live session, and the values are the
 * session ids — never the names, because agent names are not unique. A forward the model can't pin to one id answers
 * `none` and falls through to the Workspace agent.
 */
export function routeQuestions(fleet: FleetContextSession[] = []): Record<string, unknown>[] {
  return [
    {
      type: 'choice',
      name: 'command',
      instructions:
        'You are the intake router of a workspace that orchestrates coding agents. Given the user message and the live sessions, decide what intake should do. Choose forward whenever the message is a reply in an ongoing conversation, an answer to a question the user was asked, or not clearly a new piece of work. Choose forward_to_session only when the message is clearly meant for one specific live session.',
      choices: Object.entries(COMMAND_DESCRIPTIONS).map(([value, description]) => ({ value, description })),
    },
    {
      type: 'choice',
      name: 'target_session',
      instructions:
        'If you chose forward_to_session: which session is the message for? Answer with the session id, not the name — names are not unique. Answer none when no session clearly matches, when several could match, or when you chose another command.',
      choices: [
        { value: NO_TARGET, description: 'No live session is clearly the target (or the command is not forward_to_session)' },
        ...fleet.map((s) => ({
          value: s.id,
          description: `"${s.name}" — ${s.kind ?? 'session'}, ${s.status}${s.branch ? `, branch ${s.branch}` : ''}`,
        })),
      ],
    },
    {
      type: 'choice',
      name: 'kind',
      instructions: 'If this is work to be done, is it a feature or a bug? Answer for the work itself even if you chose forward.',
      choices: Object.entries(KIND_DESCRIPTIONS).map(([value, description]) => ({ value, description })),
    },
    {
      type: 'predicate',
      name: 'needs_research',
      instructions: 'Does executing this request well require gathering more context first (reading code, investigating, checking how something works) beyond a trivial, fully-specified change?',
    },
    {
      type: 'score',
      name: 'complexity',
      instructions: 'How complex is this request?',
      levels: [
        { label: 'trivial', description: 'e.g. change a button color or fix a typo: no extra context needed' },
        { label: 'moderate', description: 'clear scope, minor context needed' },
        { label: 'high', description: 'ambiguous or multi-part, research needed first' },
      ],
    },
  ];
}

/** One fleet-context session as a compact line: id first (the target key), then name, kind, status, branch. */
export function fleetLine(s: FleetContextSession): string {
  return `- ${s.id} "${s.name}" [${[s.kind, s.status, s.branch].filter(Boolean).join(', ')}]`;
}

/** The state the questions are asked against: the message itself, plus the live sessions so a reply is not misread as a new ask. */
export function routeState(input: RouteInput): string {
  const fleet = (input.fleet ?? []).filter((s) => s && s.id);
  const lines = fleet.length
    ? fleet.map(fleetLine)
    : (input.sessionLines ?? []).filter(Boolean);
  return [
    `[user message]`,
    input.text,
    '',
    lines.length ? `[live sessions in this workspace]\n${lines.join('\n')}` : '[live sessions in this workspace]\nnone',
  ].join('\n');
}

interface GatewayAnswer {
  type: string;
  name: string | null;
  probability?: number;
  choice?: string;
  confidence?: number;
  probabilities?: { value?: unknown; label?: unknown; probability: number }[];
  score?: number;
}

/** Parse the gateway's answers array into a RouteDecision, or null when anything needed is missing or out of shape. */
export function parseRoute(answers: GatewayAnswer[], model: string, latencyMs: number, at: number): RouteDecision | null {
  const byName = new Map(answers.filter((a) => a && typeof a.name === 'string').map((a) => [a.name as string, a]));
  const command = byName.get('command');
  const kind = byName.get('kind');
  const research = byName.get('needs_research');
  const complexity = byName.get('complexity');
  if (!command || command.type !== 'choice' || typeof command.choice !== 'string') return null;
  if (!(command.choice in COMMAND_DESCRIPTIONS)) return null;
  const confidence = typeof command.confidence === 'number' ? command.confidence : 0;
  const kindChoice = kind?.choice === 'bug' ? 'bug' : 'feature';
  // The forward's target is the session id the model picked — anything else (`none`, a missing answer, a non-string)
  // leaves it null, and a null target never acts: the message goes to the Workspace agent.
  const target = byName.get('target_session');
  const targetSessionId =
    command.choice === 'forward_to_session' && typeof target?.choice === 'string' && target.choice !== NO_TARGET ? target.choice : null;
  return {
    command: command.choice as RouteCommand,
    confidence,
    kind: kindChoice,
    complexity: typeof complexity?.score === 'number' ? complexity.score : 1,
    needsResearch: typeof research?.probability === 'number' ? research.probability : 0,
    source: 'decision-model',
    model,
    latencyMs,
    at,
    targetSessionId,
  };
}

export type DecideFetch = (url: string, init: { headers: Record<string, string>; body: string }) => Promise<{ status: number; json: unknown }>;

const realFetch: DecideFetch = async (url, init) => {
  const res = await fetch(url, { method: 'POST', headers: init.headers, body: init.body });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

/**
 * Route one user message. Resolves to null — never throws — when the router is off, the key is missing, the call fails
 * or times out, or the answer can't be parsed: the caller then forwards to the Workspace agent as before.
 */
export async function decideRoute(input: RouteInput, fetchImpl: DecideFetch = realFetch, env: NodeJS.ProcessEnv = process.env): Promise<RouteDecision | null> {
  if (!routerEnabled(env)) return null;
  const start = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ROUTE_TIMEOUT_MS);
  try {
    const body = JSON.stringify({ model: decisionModel(), input: routeState(input), questions: routeQuestions(input.fleet ?? []) });
    // `fetch` has no per-call timeout of its own here: race it against the abort clock.
    const result = await Promise.race([
      fetchImpl('https://ai-gateway.vercel.sh/v1/decisions', {
        headers: { Authorization: `Bearer ${env.AI_GATEWAY_API_KEY}`, 'Content-Type': 'application/json' },
        body,
      }),
      new Promise<null>((resolve) => {
        ac.signal.addEventListener('abort', () => resolve(null), { once: true });
      }),
    ]);
    if (!result || result.status >= 400) return null;
    const answers = (result.json as { answers?: GatewayAnswer[] })?.answers;
    if (!Array.isArray(answers)) return null;
    return parseRoute(answers, decisionModel(), Date.now() - start, Date.now());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the router's answer is confident enough to act on directly; anything else goes to the Workspace agent. */
export function shouldAct(d: RouteDecision | null): d is RouteDecision {
  if (!d || d.command === 'forward') return false;
  // A forward answers to the higher bar: below it the router acts as if it had never spoken.
  if (d.command === 'forward_to_session') return shouldForward(d);
  return d.confidence >= MIN_CONFIDENCE;
}

/**
 * Whether a `forward_to_session` decision may deliver directly: the higher confidence bar, plus a target the model
 * actually pinned to one session id. The caller still verifies the id against the live fleet before delivering.
 */
export function shouldForward(d: RouteDecision | null): d is RouteDecision & { targetSessionId: string } {
  return Boolean(d) && d!.command === 'forward_to_session' && d!.confidence >= FORWARD_MIN_CONFIDENCE && typeof d!.targetSessionId === 'string' && d!.targetSessionId.length > 0;
}

// ---- Acting on a decision --------------------------------------------------------------------------------------

import type { Orchestrator, Workspace } from '@shephrd/shared';
import { getRequest, saveRequest } from './ledger.ts';
import { sendToSession, spawnSession, type Spawned } from './sessions.ts';
import { sessionStates, type SessionStateStore } from './session-state.ts';

/** The commands the router may act on by itself; `check_status` and `forward` fall through to the Workspace agent. */
export const SPAWN_COMMANDS = new Set<RouteCommand>(['worker_local', 'worker_cloud', 'spawn_researcher']);

/** A Session title from the user's own words: the first line, trimmed to a tab label's length. */
export function titleFor(text: string): string {
  const first = text.split('\n').find((l) => l.trim())?.trim() ?? 'request';
  return first.length <= 60 ? first : `${first.slice(0, 57)}…`;
}

/** The research Session's extra instructions; a worker spawns with the user's words alone (enrichment adds context). */
export const RESEARCH_NOTE = [
  'Intake routed this as research-first: gather the context this request needs before anything is built.',
  'Investigate against the real code and docs, then deliver what you found (`report_to_workspace` status `delivered`, outcome `answer`): the answer itself, the evidence, and what you recommend as the next step. Do not change code or open a PR.',
  '',
].join('\n');

/**
 * Spawn the Session a confident routing decision calls for, and record the decision on its ledger request. Throws when
 * the spawn itself fails (the caller falls back to forwarding the message to the Workspace agent).
 */
export async function spawnForRoute(ws: Workspace, text: string, decision: RouteDecision): Promise<Spawned> {
  const researcher = decision.command === 'spawn_researcher';
  const runner = decision.command === 'worker_cloud' ? ('cloud' as const) : decision.command === 'worker_local' ? ('local' as const) : undefined;
  const conf = decision.confidence.toFixed(2);
  const spawned = await spawnSession(ws, {
    title: titleFor(text),
    prompt: researcher ? `${RESEARCH_NOTE}${text}` : text,
    request: text.slice(0, 500),
    kind: decision.kind,
    outcome: researcher ? 'answer' : undefined,
    runner,
    runnerReason: `intake router: ${decision.command} at ${conf} confidence (${decision.model})`,
    runnerBy: 'intake-router',
  });
  const req = getRequest(spawned.requestId);
  if (req) {
    req.routing = decision;
    saveRequest(req);
  }
  return spawned;
}

/**
 * What a forwarded message is told before the user's words, on top of the `[from the Workspace agent]` prefix
 * `sendToSession` already adds: the relay is visible, so a misdirected forward reads as one in the Session's
 * transcript and the Session can say so instead of acting on a message never meant for it.
 */
export function forwardNote(decision: RouteDecision): string {
  return [
    `The user sent this message to the Workspace assistant, and the intake router forwarded it directly to you (${decision.confidence.toFixed(2)} confidence) without the Workspace agent re-reading it.`,
    `If it was not meant for you — another Session, or the Workspace agent itself — say so in your reply instead of acting on it.`,
    '',
    '',
  ].join('\n');
}

/** What `forwardForRoute` needs, injectable for the tests; the real wiring is the same machinery `send_to_session` uses. */
export interface ForwardDeps {
  send?: typeof sendToSession;
  states?: Pick<SessionStateStore, 'touched'>;
}

/**
 * Deliver the user's message into the Session a confident `forward_to_session` decision named, exactly the way the
 * `send_to_session` tool does (`sendToSession`: typed into the Session's pane with the `[from the Workspace agent]`
 * prefix, logged on the ledger request). Then the projection is touched (the Session heard something) and the routing
 * decision recorded on the request. Throws when the delivery itself fails — the caller falls back to the Workspace
 * agent as with a failed spawn.
 */
export async function forwardForRoute(o: Orchestrator, text: string, decision: RouteDecision, deps: ForwardDeps = {}): Promise<string | null> {
  const send = deps.send ?? sendToSession;
  const states = deps.states ?? sessionStates;
  const requestId = await send(o, `${forwardNote(decision)}${text}`, { text: text.slice(0, 500) });
  states.touched(o.id);
  if (requestId) {
    const req = getRequest(requestId);
    if (req) {
      req.routing = decision;
      saveRequest(req);
    }
  }
  return requestId;
}
