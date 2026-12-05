import { randomUUID } from 'node:crypto';
import type { AttentionItem, CallAction, CallToolResult, Orchestrator, OutcomeDecisionKind, PendingPromptAnswer } from '@shephrd/shared';
import { OUTCOME_DECISION_KINDS } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { findSession } from '../workspace-agent/scope.ts';
import { describeFacts, type WorkspaceFacts } from '../workspace-agent/standups.ts';
import { callRail, cardChoices, describeCards, describeSessions } from './context.ts';
import type { RealtimeToolSchema } from './provider.ts';

/**
 * The tools a call's model can use, run on the server (`POST /api/calls/:id/tool`) through the same code the Workspace
 * agent's tools use (`workspace-agent/agent.ts`): reads (`project_state`, `read_session`) and three writes
 * (`send_to_session`, `answer_card`, `ask_workspace_agent`).
 *
 * - Every write needs `confirmed: true`; without it nothing happens and the model is told to read the action back and
 *   wait for a spoken yes. The instructions say the same (`context.ts`).
 * - `merge_pr` and `close_session` are not exposed; such work goes to the Workspace agent in text.
 * - `answer_card` does on a call exactly what a paired phone may do (lan/app.ts): answer a hook-held prompt
 *   (`/prompts/:id/answer`, never typing into a screen), decide on a delivered outcome (`/attention/outcome`), or pick a
 *   chat decision's choice (a reply in the Workspace agent chat). PR merges, pasted keys, the Workspace agent's own
 *   approvals and screen-parsed prompts stay on the screen.
 * - Tools return fast: `send_to_session` delivers and returns; it never waits for the Session's reply.
 * - Every output is text the model reads, redacted and clipped. A failure is an output too ("Failed: …"), never a throw.
 */

/** What the tools need from the rest of the server; injected so tests run without herdr or the Agent SDK. */
export interface ToolDeps {
  /** The Workspace's Projects/Sessions (project level, its own only). */
  sessions: (workspaceId: string) => Orchestrator[];
  /** The Workspace's standup facts (`standups.ts`), gathered fresh. */
  facts: (workspaceId: string) => Promise<WorkspaceFacts>;
  /** Its open Needs-you cards (`Attention.list`). */
  attention: (workspaceId: string) => AttentionItem[];
  /** An agent's recent conversation as text (`sessions.ts` `readAgentText`). */
  readSession: (paneId: string, messages: number) => Promise<string>;
  /** Type a prompt into a Session's Lead (`sessions.ts` `sendToSession`). */
  sendToSession: (o: Orchestrator, prompt: string) => Promise<void>;
  /** A message into the Workspace agent chat, as if typed there (`POST /workspaces/:id/agent/messages`). */
  messageWorkspaceAgent: (workspaceId: string, text: string) => void | Promise<void>;
  /** Answer a hook-held prompt (`POST /prompts/:id/answer`). */
  answerPrompt: (promptId: string, answer: PendingPromptAnswer) => Promise<void>;
  /** Decide on a delivered outcome card (`POST /attention/outcome`). */
  decide: (cardId: string, decision: OutcomeDecisionKind, note: string | null) => Promise<void>;
}

export interface ToolCall {
  workspaceId: string;
  name: string;
  args: Record<string, unknown>;
  now: number;
}

/** Longest tool output handed back to the model, in characters. */
const MAX_OUTPUT = 8000;
const DECISIONS: OutcomeDecisionKind[] = [...OUTCOME_DECISION_KINDS];

const confirmed = { type: 'boolean', description: 'true only after you read this exact action back to the user and they clearly said yes. Otherwise false.' };
const sessionRef = { type: 'string', description: 'The Session: its name or id from the snapshot or project_state.' };

/** The tool schemas baked into the realtime session (JSON Schema). */
export const CALL_TOOLS: RealtimeToolSchema[] = [
  {
    type: 'function',
    name: 'project_state',
    description: "Fresh state of this project: every Session (status, branch, plan, PRs, whether it is still running), the Needs-you cards with their ids and choices, open PRs, and the Workspace's recent requests. Read-only.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'read_session',
    description: "Read a Session's recent conversation (what it said and did last). Read-only.",
    parameters: {
      type: 'object',
      properties: { session: sessionRef, messages: { type: 'integer', minimum: 5, maximum: 60, description: 'How many recent messages (default 20).' } },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'send_to_session',
    description: 'Send a message to an existing Session, typed into its agent as an instruction from the Workspace agent. Returns as soon as it is delivered. Read the message back to the user and get a yes first.',
    parameters: {
      type: 'object',
      properties: { session: sessionRef, message: { type: 'string', description: 'The instruction, self-contained, in a sentence or two.' }, confirmed },
      required: ['session', 'message', 'confirmed'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'answer_card',
    description:
      "Answer a Needs-you card: pick one of a Session's prompt choices or a decision's choices (`choice`), or decide on a delivered plan / ops result / answer (`decision`). Merging PRs and pasting keys are not available on a call. Read the answer back to the user and get a yes first.",
    parameters: {
      type: 'object',
      properties: {
        card: { type: 'string', description: 'The card id, e.g. prompt:… / outcome:… / ask:…' },
        choice: { type: 'string', description: 'For a prompt or a decision: the choice label (or its number).' },
        decision: { type: 'string', enum: DECISIONS, description: 'For a delivered plan / ops / answer card.' },
        note: { type: 'string', description: 'Optional: what to change (with request-changes or retry), or a typed answer to a prompt that takes one.' },
        confirmed,
      },
      required: ['card', 'confirmed'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'ask_workspace_agent',
    description:
      'Hand longer or complex work to the Workspace agent (the text agent of this project), as a message in its chat: starting a new Session, research, merges, closing Sessions, anything with several steps. It works on it after this tool returns. Read the request back to the user and get a yes first.',
    parameters: {
      type: 'object',
      properties: { request: { type: 'string', description: "What the user wants, self-contained, in the user's terms." }, confirmed },
      required: ['request', 'confirmed'],
      additionalProperties: false,
    },
  },
];

export const CALL_TOOL_NAMES = new Set(CALL_TOOLS.map((t) => t.name));

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const out = (text: string, action?: CallAction): CallToolResult => ({ output: clip(redact(text), MAX_OUTPUT), ...(action ? { action } : {}) });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const action = (label: string, ok: boolean, now: number): CallAction => ({ id: `act_${randomUUID().slice(0, 8)}`, label: clip(redact(label), 120), status: ok ? 'done' : 'failed', at: now });

const NOT_CONFIRMED =
  'Not done: this changes something, so first read the exact action back to the user and wait for a clear yes. Then call again with confirmed: true. If they said no, drop it.';

/** A Session by the Workspace agent's rules (`findSession`), else the one whose name contains the words (speech is loose). */
export function resolveSession(sessions: Orchestrator[], ref: string): Orchestrator | undefined {
  const exact = findSession(sessions, ref);
  if (exact) return exact;
  const needle = ref.trim().toLowerCase();
  if (!needle) return undefined;
  const loose = sessions.filter((o) => o.name.toLowerCase().includes(needle) || needle.includes(o.name.toLowerCase()));
  return loose.length === 1 ? loose[0] : undefined;
}

/** A card by id, else the one whose title contains the words. */
function resolveCard(cards: AttentionItem[], ref: string): AttentionItem | undefined {
  const exact = cards.find((c) => c.id === ref);
  if (exact) return exact;
  const needle = ref.trim().toLowerCase();
  const loose = needle ? cards.filter((c) => c.title.toLowerCase().includes(needle)) : [];
  return loose.length === 1 ? loose[0] : undefined;
}

/** A choice by number, exact label, or a label that contains it (once). */
function pick<T extends { label: string }>(options: T[], choice: string, n?: (o: T) => number): T | undefined {
  const c = choice.trim().toLowerCase();
  if (!c) return undefined;
  const byN = n && /^\d+$/.test(c) ? options.find((o) => n(o) === Number(c)) : undefined;
  if (byN) return byN;
  const exact = options.find((o) => o.label.trim().toLowerCase() === c);
  if (exact) return exact;
  const loose = options.filter((o) => o.label.toLowerCase().includes(c));
  return loose.length === 1 ? loose[0] : undefined;
}

const unknownSession = (ref: string, sessions: Orchestrator[]) => `No Session matches "${ref}". The Sessions are:\n${describeSessions(sessions)}`;

async function projectState(deps: ToolDeps, workspaceId: string): Promise<CallToolResult> {
  const [facts, cards, sessions] = [await deps.facts(workspaceId), deps.attention(workspaceId), deps.sessions(workspaceId)];
  const prs = callRail(facts, cards).prs;
  return out(
    [
      '## Needs the user',
      describeCards(cards),
      '',
      '## Sessions',
      describeSessions(sessions),
      '',
      '## Open PRs',
      prs.length ? prs.map((p) => `- PR ${p.number ?? p.url} ${p.state}${p.checks ? `, checks ${p.checks}` : ''}`).join('\n') : 'None.',
      '',
      '## Detail',
      describeFacts(facts) || 'No agent is active.',
    ].join('\n'),
  );
}

async function answerCard(deps: ToolDeps, call: ToolCall): Promise<CallToolResult> {
  const { workspaceId, args, now } = call;
  const cards = deps.attention(workspaceId);
  const ref = str(args.card);
  const card = resolveCard(cards, ref);
  if (!card) return out(`No open card "${ref}". The open cards are:\n${describeCards(cards)}`);
  const choice = str(args.choice);
  const note = str(args.note) || null;
  const title = clip(card.title, 60);

  // A Session's AskUserQuestion or permission prompt, held by its hook: answered by id, never by typing into a screen.
  if (card.prompt) {
    const p = card.prompt;
    if (p.questions.length > 1) return out(`That card asks ${p.questions.length} questions at once: the user answers it on the screen.`);
    let answer: PendingPromptAnswer;
    let said: string;
    const opt = choice ? pick(p.options, choice, (o) => o.n) : undefined;
    if (opt) {
      if (opt.effect === 'allow-always') return out('"Always allow" rules are set on the screen, not on a call. Offer the one-time choice instead.');
      answer = { answers: [{ choices: [opt.n] }] };
      said = opt.label;
    } else if (!choice && note && p.freeText) {
      answer = { answers: [{ text: note }] };
      said = note;
    } else {
      return out(`Pick one of the card's ${cardChoices(card)}.`);
    }
    await deps.answerPrompt(p.id, answer);
    return out(`Answered "${title}": ${said}.`, action(`Answered ${title}: ${said}`, true, now));
  }

  // A delivered plan / ops result / answer: approve or request changes, done or retry, got it.
  if (card.id.startsWith('outcome:')) {
    const decision = str(args.decision) as OutcomeDecisionKind;
    if (!DECISIONS.includes(decision) || !card.actions.includes(decision)) return out(`That card takes a decision: ${cardChoices(card)}.`);
    await deps.decide(card.id, decision, note);
    return out(`Recorded "${decision}" on "${title}".`, action(`${decision} on ${title}`, true, now));
  }

  // A decision the Workspace agent asked in chat: the pick goes in as the chat's own reply (Wire.swift `Re: …`).
  if (card.id.startsWith('ask:') && card.options.length) {
    const opt = pick(card.options, choice);
    if (!opt) return out(`Pick one of the card's ${cardChoices(card)}.`);
    await deps.messageWorkspaceAgent(workspaceId, `Re: ${card.title} (approval ${card.id}) — ${opt.label}${note ? `. ${note}` : ''}`);
    return out(`Picked "${opt.label}" for "${title}".`, action(`${title}: ${opt.label}`, true, now));
  }

  return out(`That card can't be answered on a call (${cardChoices(card)}). Offer to hand it to the Workspace agent instead.`);
}

/** Run one tool. Never throws: a failure is an output the model can say out loud. */
export async function runTool(deps: ToolDeps, call: ToolCall): Promise<CallToolResult> {
  const { workspaceId, name, args, now } = call;
  const isWrite = name === 'send_to_session' || name === 'answer_card' || name === 'ask_workspace_agent';
  if (!CALL_TOOL_NAMES.has(name)) return out(`There is no tool "${name}" on a call. Merging PRs and closing Sessions go to ask_workspace_agent.`);
  if (isWrite && args.confirmed !== true) return out(NOT_CONFIRMED);
  try {
    switch (name) {
      case 'project_state':
        return await projectState(deps, workspaceId);
      case 'read_session': {
        const sessions = deps.sessions(workspaceId);
        const o = resolveSession(sessions, str(args.session));
        if (!o) return out(unknownSession(str(args.session), sessions));
        const n = Math.min(60, Math.max(5, Number.isInteger(args.messages) ? (args.messages as number) : 20));
        const text = await deps.readSession(o.leadPaneId, n);
        // The end matters most: what it said last.
        return out(`"${o.name}" (${o.status}), most recent last:\n${text.length > MAX_OUTPUT - 200 ? `…${text.slice(-(MAX_OUTPUT - 200))}` : text}`);
      }
      case 'send_to_session': {
        const sessions = deps.sessions(workspaceId);
        const o = resolveSession(sessions, str(args.session));
        if (!o) return out(unknownSession(str(args.session), sessions));
        const message = str(args.message);
        if (!message) return out('Nothing to send: message is empty.');
        await deps.sendToSession(o, message);
        return out(`Sent to "${o.name}". It works on it now; nothing to wait for.`, action(`Sent to ${o.name}: ${message}`, true, now));
      }
      case 'answer_card':
        return await answerCard(deps, call);
      case 'ask_workspace_agent': {
        const request = str(args.request);
        if (!request) return out('Nothing to hand over: request is empty.');
        await deps.messageWorkspaceAgent(workspaceId, `(From my voice call) ${request}`);
        return out('Handed to the Workspace agent; it works on it in the chat.', action(`Asked the Workspace agent: ${request}`, true, now));
      }
    }
  } catch (err) {
    const msg = clip(oneLine((err as Error).message ?? String(err)), 300);
    return out(`Failed: ${msg}`, isWrite ? action(`${name.replace(/_/g, ' ')} failed: ${msg}`, false, now) : undefined);
  }
  return out(`There is no tool "${name}" on a call.`);
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The model's arguments JSON text, as an object (`{}` for empty), or null when it isn't one. */
export function parseArgs(text: string): Record<string, unknown> | null {
  if (!text || !text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
