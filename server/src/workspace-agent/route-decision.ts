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

/** `SHEPHRD_INTAKE_ROUTER=0` turns the router off entirely, key or no key. */
export function routerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SHEPHRD_INTAKE_ROUTER !== '0' && Boolean(env.AI_GATEWAY_API_KEY);
}

export interface RouteInput {
  /** The user's message, verbatim. */
  text: string;
  /** One line per live Session in the Workspace (title + state), so the router can tell a new ask from a reply. */
  sessionLines?: string[];
}

const COMMAND_DESCRIPTIONS: Record<RouteCommand, string> = {
  worker_local: 'Simple, well-scoped change or fix a worker can start on directly right now, on this machine (uses local files, the simulator, local services, or uncommitted work)',
  worker_cloud: 'Simple, well-scoped change or fix a worker can start on directly right now, suited to a cloud box (long-running, heavy, or parallel work in a clean checkout)',
  spawn_researcher: 'Context is missing or the task is non-trivial, multi-part or ambiguous: a researcher or planner must investigate before any work starts',
  check_status: 'A question about existing work, workers, PRs or past events: answer from evidence, spawn nothing',
  forward: 'Anything else: a reply in the ongoing conversation, an answer to a pending question, small talk, an approval or decision, or too ambiguous to route',
};

const KIND_DESCRIPTIONS: Record<WorkKind, string> = {
  feature: 'A new capability, change or improvement: something should work differently or exist that does not',
  bug: 'Something existing is broken, wrong, slow or crashing and should be fixed',
};

/** The questions, in the OpenAI-compatible decisions shape (array of named typed questions). */
export function routeQuestions(): Record<string, unknown>[] {
  return [
    {
      type: 'choice',
      name: 'command',
      instructions:
        'You are the intake router of a workspace that orchestrates coding agents. Given the user message and the live sessions, decide what intake should do. Choose forward whenever the message is a reply in an ongoing conversation, an answer to a question the user was asked, or not clearly a new piece of work.',
      choices: Object.entries(COMMAND_DESCRIPTIONS).map(([value, description]) => ({ value, description })),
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

/** The state the questions are asked against: the message itself, plus the live sessions so a reply is not misread as a new ask. */
export function routeState(input: RouteInput): string {
  const sessions = (input.sessionLines ?? []).filter(Boolean);
  return [
    `[user message]`,
    input.text,
    '',
    sessions.length ? `[live sessions in this workspace]\n${sessions.join('\n')}` : '[live sessions in this workspace]\nnone',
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
    const body = JSON.stringify({ model: decisionModel(), input: routeState(input), questions: routeQuestions() });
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
  return Boolean(d) && d!.confidence >= MIN_CONFIDENCE && d!.command !== 'forward';
}

// ---- Acting on a decision --------------------------------------------------------------------------------------

import type { Workspace } from '@shephrd/shared';
import { getRequest, saveRequest } from './ledger.ts';
import { spawnSession, type Spawned } from './sessions.ts';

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
