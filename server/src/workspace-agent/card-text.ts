import { createHash } from 'node:crypto';
import type { AttentionItem } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { askHaiku } from './cheap-model.ts';

/**
 * A Needs-you card's short text: `AttentionItem.headline` (at most two short plain sentences, ≤ 140 chars, what
 * happened and what to decide) and `AttentionItem.check` (one "⚠ Check: …" line for something the agent says it did not
 * verify or the user must do). Everything else on the card (the long `summary`, a delivery's `details`) goes under the
 * apps' collapsed "Details".
 *
 * Where the headline comes from, first that applies:
 * 1. the agent's own (`report_to_workspace` `headline` → `OutcomeDelivery.headline`, `ask_decision` `headline` →
 *    `ChatCard.headline`);
 * 2. the card's situation, already written short by a small model (blocked / pr / done cards, attention.ts);
 * 3. one Haiku turn (`askHaiku`, cheap-model.ts) that writes both lines, cached per card and text in SQLite;
 * 4. until that is back, or when it fails: the first sentence of the summary, trimmed.
 * The check line is Haiku's when it wrote one, else the first sentence that says "not verified", "check the …" and the
 * like (`findCheck`).
 */

export const HEADLINE_MAX = 140;
export const CHECK_MAX = 100;

const clean = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*#+\s+/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Cut at a word boundary to `max` characters, with "…" when cut. */
export function clip(s: string, max: number): string {
  const t = clean(s);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:(–-]+$/, '')}…`;
}

/** An agent-sent headline, checked: trimmed, one line, at most 140 characters. Null when absent or blank. */
export function readHeadline(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  return clip(v, HEADLINE_MAX);
}

/** Sentences of a text, split on . ! ? followed by a space and a capital, digit or quote (not "0.1.0" or "e.g. x"). */
export function sentences(text: string): string[] {
  const t = clean(text);
  if (!t) return [];
  return t
    .split(/(?<=[.!?])\s+(?=["'“(]?[A-Z0-9])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The first sentence of `text`, trimmed to `max`: the fallback headline. */
export function firstSentence(text: string, max = HEADLINE_MAX): string {
  return clip(sentences(text)[0] ?? '', max);
}

/** Says the agent didn't check something, or the user has to. */
const CHECK = /\b(not verified|unverified|(?:could ?n[o']t|did ?n[o']t|was ?n[o']t able to) (?:verify|check|test|confirm)|not (?:yet )?(?:tested|checked|confirmed)|untested|please (?:check|verify|confirm|test)|you(?:'ll| will)? (?:need|have) to|you must|needs? (?:you|your) to|(?:check|verify|confirm) (?:the|that|it|in)\b|manually)/i;

/**
 * The "⚠ Check" line from an agent's own words: the first sentence that says something isn't verified or that the user
 * has to check or do it, without "by me" and similar filler. Null when nothing says so.
 */
export function findCheck(...texts: (string | null | undefined)[]): string | null {
  for (const text of texts) {
    if (!text) continue;
    for (const s of sentences(text)) {
      if (!CHECK.test(s)) continue;
      const line = s
        .replace(/^(?:note|warning|caveat)s?:\s*/i, '')
        .replace(/\bnot verified by me\b/i, 'Not verified')
        .replace(/\s+by me\b/i, '');
      return clip(line.charAt(0).toUpperCase() + line.slice(1), CHECK_MAX);
    }
  }
  return null;
}

/**
 * The text a card's short version is written from: its summary, a delivery's details, a decision's context. `without`:
 * a part to leave out (the card's builder-written headline, when the summary is that same text).
 */
export function sourceText(item: AttentionItem, without?: string): string {
  const d = item.delivery;
  const parts = [item.summary, d && d.summary !== item.summary ? d.summary : null, d?.details, d?.command ? `The user must run: ${d.command}` : null];
  if (item.chat?.context && item.chat.context !== item.summary) parts.push(item.chat.context);
  return parts.filter((x): x is string => !!x && !!x.trim() && x !== without).join('\n\n');
}

/** The agent's own headline for this card, if it sent one. */
export function agentHeadline(item: AttentionItem): string | null {
  return item.delivery?.headline ?? item.chat?.headline ?? null;
}

/** Cards whose body is something else: a hook-captured prompt or a secret request. */
const skips = (item: AttentionItem) => !!item.prompt || !!item.secret;

export function haikuPrompt(item: AttentionItem, text: string): string {
  return (
    'You write the text of a "Needs you" card that a busy person reads on their phone to decide what to do next about ' +
    'work a coding agent did. Reply with JSON only, no markdown: {"headline": string, "check": string | null}.\n' +
    `- headline: one or two short sentences in plain English, ${HEADLINE_MAX} characters at most in all: what happened and ` +
    'what they need to decide or do. No IDs, hashes, build or deploy numbers, file paths, branch names or tool names ' +
    'unless they need it to decide. Like texting a smart friend.\n' +
    `- check: null, or one short line (${CHECK_MAX} characters at most) for something the agent says it did NOT verify, or ` +
    'that the user must check or do themselves ("Check the TestFlight app for build 25."). Only if the text says so. Do ' +
    'not repeat the headline.\nUse only what the card says.\n\n' +
    `Card: ${item.title}\n\n${text.slice(0, 6000)}`
  );
}

/** Haiku's reply, parsed leniently: the first JSON object in it, lines clipped to their limits. */
export function parseReply(raw: string): { headline: string; check: string | null } | null {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as { headline?: unknown; check?: unknown };
    const headline = readHeadline(o.headline);
    if (!headline) return null;
    const check = typeof o.check === 'string' && o.check.trim() && !/^(null|none|n\/a)$/i.test(o.check.trim()) ? clip(o.check, CHECK_MAX) : null;
    return { headline, check };
  } catch {
    return null;
  }
}

db.exec(`CREATE TABLE IF NOT EXISTS attention_card_text (key TEXT PRIMARY KEY, headline TEXT NOT NULL, check_line TEXT, at INTEGER NOT NULL)`);

type Written = { headline: string; check: string | null };

/**
 * Fills `headline` and `check` on cards (`apply`), writing a missing headline with one Haiku turn per card and text.
 * `ask` is the model call (tests pass a fake). `onReady` fires when a written text lands, so attention.ts rebuilds.
 */
export class CardText {
  private cache = new Map<string, Written | 'pending' | 'failed'>();
  private ask: (prompt: string) => Promise<string>;
  private onReady: () => void;

  constructor(onReady: () => void, ask: (prompt: string) => Promise<string> = (p) => askHaiku(p)) {
    this.onReady = onReady;
    this.ask = ask;
    for (const r of db.prepare(`SELECT key, headline, check_line FROM attention_card_text ORDER BY at DESC LIMIT 500`).all() as { key: string; headline: string; check_line: string | null }[]) {
      this.cache.set(r.key, { headline: r.headline, check: r.check_line });
    }
  }

  /**
   * Set `item.headline` and `item.check`. `generate: false` for a card whose summary is already a short situation (or
   * one still being written): no model call, its summary is the headline.
   */
  apply(item: AttentionItem, opts: { generate: boolean } = { generate: true }): AttentionItem {
    if (skips(item)) return item;
    const text = sourceText(item);
    const own = agentHeadline(item);
    if (own) {
      item.headline = own;
      item.check = findCheck(text);
      return item;
    }
    if (item.headline) {
      // Set by the card's builder (a situation): only the check line is missing.
      // Not from the situation itself: Shephrd wrote it and the card already shows it as the headline, so its next step
      // ("#175 … Check the media, then merge.") came back a second time as a "⚠ Check" warning. The check line is for
      // what the agent says it didn't verify; it comes from the rest of the card's text.
      item.check = item.check ?? findCheck(sourceText(item, item.headline));
      return item;
    }
    const fallback = { headline: firstSentence(text) || clip(item.title, HEADLINE_MAX), check: findCheck(text) };
    const written = opts.generate && text.length > HEADLINE_MAX ? this.written(item, text) : null;
    item.headline = written?.headline ?? fallback.headline;
    item.check = written ? written.check : fallback.check;
    return item;
  }

  private written(item: AttentionItem, text: string): Written | null {
    const key = `${item.id}|${createHash('sha1').update(text).digest('hex').slice(0, 16)}`;
    const hit = this.cache.get(key);
    if (hit === 'pending' || hit === 'failed') return null;
    if (hit) return hit;
    this.cache.set(key, 'pending');
    void (async () => {
      let out: Written | null = null;
      try {
        out = parseReply(await this.ask(haikuPrompt(item, text)));
      } catch (err) {
        console.error('[attention] card headline failed:', (err as Error).message);
      }
      if (out) {
        this.cache.set(key, out);
        db.prepare(`INSERT OR REPLACE INTO attention_card_text (key, headline, check_line, at) VALUES (?, ?, ?, ?)`).run(key, out.headline, out.check, Date.now());
        this.onReady();
      } else {
        // Don't retry every rebuild: the fallback stays for this text.
        this.cache.set(key, 'failed');
      }
      if (this.cache.size > 600) this.cache.delete(this.cache.keys().next().value!);
    })();
    return null;
  }
}
