import type { MemoryKind } from '@shephrd/shared';
import { REDACTED, redact } from '../redact.ts';

/**
 * Distil durable memories from what the user says and what happens, pure. No model call: deterministic rules a test
 * can pin, run locally on every message.
 *
 * - `distilMessage(text)`: the sentences of a user message that state a preference ("always…", "never…", "I prefer…",
 *   "from now on…"), a decision ("let's go with…", "we decided…") or a project fact ("staging runs on…", "our API
 *   is…"). Questions, quotes, code, Shephrd's own `[report]`-style prompts and anything carrying a redacted secret are
 *   skipped.
 * - `decisionMemory`, `playbookMemory`, `outcomeMemory`: one durable memory from a picked decision card, a playbook rule
 *   change, a delivered outcome or a merged PR.
 */

export interface Distilled {
  kind: Extract<MemoryKind, 'preference' | 'decision' | 'fact' | 'outcome'>;
  text: string;
  importance: number;
}

const PREFERENCE =
  /\b(always|never|from now on|going forward|by default|(?:i|we) (?:prefer|like|want|hate|dislike|don'?t (?:like|want))|i'?d (?:prefer|rather|like)|prefer(?:ably)?|please (?:always|never|don'?t|stop|keep|use|avoid)|don'?t (?:ever|use|add|touch|start|send|open|merge|push|commit|ask)|do not|stop (?:doing|using|adding|sending|asking)|avoid|instead of|rather than|no more|keep (?:it|them|replies|answers|messages|prs?) (?:short|small|brief|concise))\b/i;
const DECISION =
  /\b((?:we|i)(?:'ll| will| are going to| am going to)? (?:go with|switch to|stick with|settle on|standardi[sz]e on|move to)|let'?s (?:go with|use|switch to|stick with|keep|drop|move to)|(?:we|i) (?:decided|chose|picked|agreed)|decided to|decision(?: is)?:|going with|approved)\b/i;
const FACT =
  /\b(lives in|is hosted on|(?:runs|run) on|deploys? (?:to|via|from|with)|is deployed (?:to|on|via)|(?:the|our) (?:staging|prod(?:uction)?|api|backend|frontend|database|db|repo|domain|stack|client|customer|ci|app|server)\w* (?:is|are|uses|runs|lives|needs|has|requires)|is owned by|(?:our|the) (?:main|default) branch is|port \d{2,5})\b/i;

/**
 * Prompts Shephrd itself writes into the Workspace agent's chat (every `SystemTag`, `[shephrd approval]`, the first turn
 * of an auto-started agent): never the user's words. Learned from, they would bring back a memory the user deleted.
 */
const MACHINE = /^\s*(\[(?:report|reminder|routine|prodwatch|shephrd[^\]]*|from [^\]]*)\]|Re: .*\(approval ask:|<shephrd-|This Workspace was just opened in herdr\.)/i;

/** Split into sentences, keeping out code blocks, quotes and list markers. */
export function sentences(text: string): string[] {
  const noCode = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, (m) => m.replace(/[.!?]/g, ' '));
  const out: string[] = [];
  for (const line of noCode.split(/\n+/)) {
    const l = line.trim();
    if (!l || l.startsWith('>')) continue;
    const body = l.replace(/^(?:[-*•]|\d+[.)])\s+/, '');
    for (const s of body.split(/(?<=[.!?])\s+(?=[A-Z"'(])|;\s+/)) {
      const t = s.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function tidy(s: string): string {
  let t = s.replace(/\s+/g, ' ').trim();
  t = t.replace(/^(?:also|and|but|so|oh|btw|fyi|note|ps|p\.s\.)[,:]?\s+/i, '');
  if (t.length > 240) t = `${t.slice(0, 237).replace(/\s+\S*$/, '')}…`;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** The durable memories in one message from the user. */
export function distilMessage(text: string): Distilled[] {
  if (!text || MACHINE.test(text)) return [];
  const out: Distilled[] = [];
  const seen = new Set<string>();
  for (const raw of sentences(text)) {
    // A sentence that carries a secret (or a redaction marker) is never kept, not even redacted.
    if (raw.includes(REDACTED) || redact(raw) !== raw) continue;
    if (/\?\s*$/.test(raw)) continue;
    const n = wordCount(raw);
    if (n < 4 || n > 60) continue;
    if (/^https?:\/\/\S+$/.test(raw)) continue;
    let kind: Distilled['kind'] | null = null;
    let importance = 0;
    if (DECISION.test(raw)) {
      kind = 'decision';
      importance = 0.8;
    } else if (PREFERENCE.test(raw)) {
      kind = 'preference';
      importance = 0.85;
    } else if (FACT.test(raw)) {
      kind = 'fact';
      importance = 0.7;
    }
    if (!kind) continue;
    const t = tidy(raw);
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, text: t, importance });
  }
  return out.slice(0, 6);
}

/** The user's pick on a decision card. */
export function decisionMemory(question: string, chosen: string, label?: string | null): Distilled | null {
  const q = question.replace(/\s+/g, ' ').trim();
  if (!q || !chosen.trim()) return null;
  return { kind: 'decision', text: tidy(`Decided "${q.slice(0, 160)}": ${(label || chosen).trim().slice(0, 120)}`), importance: 0.8 };
}

/** A playbook rule the user (or the agent, on the user's word) added: a standing preference. */
export function playbookMemory(rule: string, section: string | null): Distilled | null {
  const r = rule.replace(/\s+/g, ' ').trim();
  if (!r || r.includes(REDACTED) || redact(r) !== r) return null;
  return { kind: 'preference', text: tidy(`${section ? `${section}: ` : ''}${r}`), importance: 0.9 };
}

/** A delivered outcome or a merged PR: what came out of a request. */
export function outcomeMemory(what: string, request: string | null, detail: string | null): Distilled | null {
  const w = what.replace(/\s+/g, ' ').trim();
  if (!w) return null;
  const parts = [w, request ? `for "${request.replace(/\s+/g, ' ').trim().slice(0, 140)}"` : null, detail ? `— ${detail.replace(/\s+/g, ' ').trim().slice(0, 200)}` : null];
  return { kind: 'outcome', text: parts.filter(Boolean).join(' ').slice(0, 420), importance: 0.65 };
}
