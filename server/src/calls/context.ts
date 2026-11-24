import type { AttentionItem, CallAction, CallRail, CallRailItem, CallTranscriptLine, Orchestrator, StandupPr } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { describeFacts, type WorkspaceFacts } from '../workspace-agent/standups.ts';

/**
 * What a call knows when it starts: the realtime session's instructions (how to talk on a call, the confirm-before-write
 * rule, and a compact snapshot of the Workspace so the first answer needs no tool call) and the call screen's rail.
 * Built from the same facts as the Workspace's standup card (`standups.ts` `describeFacts`) plus its Needs-you cards.
 * Pure: the facts and cards are passed in. Everything is redacted (`redact.ts`) before it reaches the provider.
 */

/** The snapshot's share of the instructions, in characters (the facts' activity lines are what grows). */
const MAX_FACTS = 7000;
const MAX_CARDS = 12;
/** A resumed call's share of the instructions: its most recent lines, in characters. */
const MAX_SO_FAR = 6000;
const MAX_SO_FAR_LINES = 40;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** One Needs-you card as the rail shows it. */
export function railItem(i: AttentionItem): CallRailItem {
  const detail = oneLine(i.headline || i.summary || '');
  return { id: i.id, title: clip(oneLine(i.title), 160), ...(detail ? { detail: clip(detail, 200) } : {}) };
}

/** The Workspace's open PRs from its facts, once each. */
export function openPrs(facts: WorkspaceFacts): StandupPr[] {
  const seen = new Set<string>();
  const out: StandupPr[] = [];
  for (const p of facts.agents.flatMap((a) => a.prs)) {
    if ((p.state !== 'open' && p.state !== 'draft') || seen.has(p.url)) continue;
    seen.add(p.url);
    out.push(p);
  }
  return out;
}

export function callRail(facts: WorkspaceFacts, cards: AttentionItem[]): CallRail {
  return { needsYou: cards.slice(0, MAX_CARDS).map(railItem), prs: openPrs(facts) };
}

/** What `answer_card` can do with a card, for the model: its choices, or its decisions. */
export function cardChoices(i: AttentionItem): string {
  if (i.prompt) {
    const q = i.prompt.questions;
    if (q.length > 1) return `${q.length} questions: answer on screen`;
    return `choices: ${i.prompt.options.map((o) => o.label).join(' / ')}${i.prompt.freeText ? ' (or a typed answer)' : ''}`;
  }
  if (i.id.startsWith('outcome:')) {
    const d = i.actions.filter((a) => a === 'approve' || a === 'request-changes' || a === 'done' || a === 'retry' || a === 'acknowledge');
    return d.length ? `decisions: ${d.join(' / ')}` : 'nothing to decide on a call';
  }
  if (i.id.startsWith('ask:') && i.options.length) return `choices: ${i.options.map((o) => o.label).join(' / ')}`;
  if (i.kind === 'pr') return 'a PR to review: merging is not available on a call';
  if (i.secret) return 'a key to paste on the card: not by voice';
  return 'answer it on the screen';
}

/** The Needs-you cards as the model reads them (the ids `answer_card` takes). */
export function describeCards(cards: AttentionItem[]): string {
  if (!cards.length) return 'Nothing needs the user right now.';
  return cards
    .slice(0, MAX_CARDS)
    .map((i) => {
      const body = oneLine(i.headline || i.summary || '');
      return `- [${i.id}] (${i.kind}) ${clip(oneLine(i.title), 160)}${body ? ` — ${clip(body, 200)}` : ''} · ${cardChoices(i)}`;
    })
    .join('\n');
}

/** The Sessions by name and id, for `send_to_session` / `read_session`. */
export function describeSessions(sessions: Orchestrator[]): string {
  if (!sessions.length) return 'No Sessions are open.';
  return sessions.map((o) => `- "${o.name}" [${o.id}]${o.session?.branch ? ` on ${o.session.branch}` : ''}: ${o.status}${o.needsYou ? ', waiting on the user' : ''}`).join('\n');
}

export interface CallContextInput {
  workspaceName: string;
  facts: WorkspaceFacts;
  cards: AttentionItem[];
  sessions: Orchestrator[];
  now: number;
  /** What the user called about (a Needs-you card's title, from the notification action): the call starts there. */
  topic?: string;
  /** Set when the call resumes after its connection dropped (`POST /calls/:id/resume`): what was said so far. */
  transcript?: CallTranscriptLine[];
  /** With `transcript`: what the call's tools already did. */
  actions?: CallAction[];
}

/**
 * The call so far, for a resumed session: its most recent lines (oldest first, older ones dropped first), then what
 * was already done, so the model neither repeats itself nor redoes a write.
 */
export function describeSoFar(transcript: CallTranscriptLine[], actions: CallAction[] = []): string {
  const lines: string[] = [];
  let used = 0;
  for (const l of [...transcript].reverse().slice(0, MAX_SO_FAR_LINES)) {
    const line = `${l.who === 'user' ? 'User' : 'You'}: ${clip(oneLine(l.text), 400)}`;
    if (used + line.length > MAX_SO_FAR) break;
    used += line.length;
    lines.unshift(line);
  }
  const done = actions.map((a) => `- ${a.status === 'done' ? 'done' : 'failed'}: ${a.label}`);
  return [lines.length ? lines.join('\n') : 'Nothing was said yet.', ...(done.length ? ['', 'Already done on this call (don\'t do these again):', ...done] : [])].join('\n');
}

/** The realtime session's instructions. */
export function callInstructions(c: CallContextInput): string {
  const facts = clip(describeFacts(c.facts), MAX_FACTS);
  return redact(
    [
      `You are the Workspace agent for the "${c.workspaceName}" project, on a live voice call with its owner (the user). You supervise the coding agents ("Sessions") working in this repo; you don't write code yourself.`,
      '',
      '# How to talk',
      '- This is a phone call. Speak briefly: one to three short sentences per turn, plain spoken words. No markdown, no bullet lists, no URLs, no ids or hashes unless the user asks. Say a PR as "PR 42".',
      '- Answer from the snapshot below first. Call project_state when you need fresher or fuller detail, and read_session to hear what one Session is doing now.',
      '- While a tool runs, say a few words ("One second, checking") rather than going silent.',
      '- If you don\'t know, say so. Never invent work, PRs or numbers.',
      '',
      ...(c.topic
        ? ['# Why they called', c.transcript ? `The user called about: ${c.topic}.` : `The user called about: ${c.topic}. Start there: open the call by saying in a sentence where that stands, then ask what they want to do.`, '']
        : []),
      '# Doing things: always confirm first',
      '- send_to_session, answer_card and ask_workspace_agent change things. Before calling one, read back exactly what you will do ("I\'ll tell Share links: rebase on main. Okay?") and wait for the user to clearly say yes.',
      '- Only after that yes, call the tool with confirmed: true. If they say no, hesitate or change it, don\'t call it. Never set confirmed: true without a spoken yes for that exact action.',
      '- After a write, say in a few words that it is done (or that it failed and why).',
      '- Long or complex work — starting a new Session, research, anything with several steps, merging a PR, closing a Session — goes to ask_workspace_agent: it is handled in text after the call. You cannot merge PRs or close Sessions on a call.',
      '- Tools return at once: send_to_session delivers the message and the Session works on it afterwards.',
      '',
      `# Snapshot (${new Date(c.now).toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
      '## Needs the user (card ids for answer_card)',
      describeCards(c.cards),
      '',
      '## Sessions (names or ids for send_to_session / read_session)',
      describeSessions(c.sessions),
      '',
      '## What each agent is doing',
      facts || 'No agent is active in this Workspace.',
      ...(c.transcript
        ? [
            '',
            '# The call so far',
            'The connection dropped for a moment and this is the same call, picked up again. Don\'t greet the user or start over: carry on from the last line below. If you were in the middle of an answer, say in a few words that you got cut off and finish it briefly. If the user was waiting on a yes for an action, ask again before you do it.',
            describeSoFar(c.transcript, c.actions),
          ]
        : []),
    ].join('\n'),
  );
}
