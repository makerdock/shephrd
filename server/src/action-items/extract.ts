import { redact } from '../redact.ts';

/**
 * Text (a meeting's notes, a dictation) → the user's own to-dos, one plain line each. The text goes to the cheap model
 * once and is never stored or logged: the callers keep only the lines this returns.
 */

export const MAX_TEXT = 12_000;
export const MAX_PER_SOURCE_ITEM = 8;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What an extractor is: text in, lines out, null when the model failed (the keyword fallback takes over). */
export type Extractor = (text: string, context: { source: 'granola' | 'wispr'; title: string }) => Promise<string[] | null>;

export function extractPrompt(text: string, source: 'granola' | 'wispr', title: string): string {
  const what = source === 'granola' ? `the notes of the meeting "${title}"` : 'a voice dictation by the user';
  return (
    `You pull action items out of ${what}, for the user's dashboard. List ONLY things the USER themselves has to do ` +
    `or follow up on: explicit to-dos, commitments they made, things they were asked to do. Skip other people's tasks, ` +
    `summaries, decisions already made, ideas with no owner and anything vague. Each item is one plain line under 90 ` +
    `characters starting with a verb. Use ONLY the text below; never invent anything. Nothing for the user → {"items": []}.\n` +
    `Answer ONLY with JSON: {"items": ["Send Maya the pricing deck", "..."]}.\n\n${redact(clip(text, MAX_TEXT))}`
  );
}

/** The model's reply (possibly fenced) → lines. Null when unusable; `[]` is a real "nothing". */
export function readExtract(reply: string): string[] | null {
  const m = reply.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j: unknown;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const items = (j as { items?: unknown })?.items;
  if (!Array.isArray(items)) return null;
  return items
    .filter((i): i is string => typeof i === 'string' && !!i.trim())
    .map((i) => clip(i.replace(/\s+/g, ' ').trim(), 160))
    .slice(0, MAX_PER_SOURCE_ITEM);
}

const TODO = /\b(action items?|to-?dos?|follow[- ]?up|i need to|i have to|i should|i('| wi)ll|remind me|don'?t forget|next steps?)\b/i;

/** The keyword fallback: the sentences that read like a to-do, as they are written. */
export function factsExtract(text: string): string[] {
  const lines = text
    .split(/\n|(?<=[.!?])\s+/)
    .map((l) => l.replace(/^[\s\-*•\d.)\[\]xX]+/, '').trim())
    .filter((l) => l.length >= 8 && TODO.test(l));
  return [...new Set(lines.map((l) => clip(redact(l), 140)))].slice(0, MAX_PER_SOURCE_ITEM);
}
