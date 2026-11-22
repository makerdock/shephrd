import fs from 'node:fs';
import path from 'node:path';
import type { Orchestrator, Verdict, VerdictName } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * Verdicts wake the PA (#13). The fleet engine (`Fleet.applyVerdict`) decides *when*: Needs-you and Run-done on entry,
 * so the PA writes the Update's text, and Stalled at most once per Orchestrator per hour, so it may send a Revive
 * request. Progressing and Resting never wake it. This file holds the prompts those wakes send and the hourly gate.
 *
 * The gate limits Shephrd, not the PA: it decides whether Shephrd wakes the PA at all. What the PA does once awake
 * is still governed by its Standing instructions only (docs/adr/0003).
 */

/** Shephrd wakes the PA for a Stalled Orchestrator at most this often. */
export const STALLED_WAKE_MS = 60 * 60_000;
/** How long an Update waits for the PA's text before the template posts instead. */
export const UPDATE_TEXT_TIMEOUT_MS = 60_000;
/** Longest Update text taken from the PA; anything longer is cut. */
const MAX_UPDATE_CHARS = 400;

const VERDICT_WORDS: Record<VerdictName, string> = {
  progressing: 'Progressing',
  'needs-you': 'Needs-you',
  stalled: 'Stalled',
  'run-done': 'Run-done',
  resting: 'Resting',
};

/** The Verdict in plain words: its name, and the fact or Laya's confidence that decided it. */
export function verdictLine(v: Verdict): string {
  const why = v.source === 'fact' ? (v.fact ? `fact: ${v.fact}` : 'fact') : `Laya, ${Math.round(v.confidence * 100)}% sure`;
  return `${VERDICT_WORDS[v.verdict]} (${why})`;
}

/**
 * When Shephrd last woke the PA for each Orchestrator being Stalled, kept in `<dataDir>/pa/stalled-wakes.json` so a
 * server restart doesn't reset the hour.
 */
export class StalledGate {
  private readonly file = path.join(config.dataDir, 'pa', 'stalled-wakes.json');
  private last: Record<string, number>;

  constructor() {
    this.last = this.read();
  }

  /** No wake for this Orchestrator in the last `STALLED_WAKE_MS`. */
  due(orchestratorId: string, now = Date.now()): boolean {
    return now - (this.last[orchestratorId] ?? 0) >= STALLED_WAKE_MS;
  }

  record(orchestratorId: string, now = Date.now()) {
    this.last[orchestratorId] = now;
    // Entries older than the hour gate nothing any more.
    for (const [id, t] of Object.entries(this.last)) if (now - t >= STALLED_WAKE_MS) delete this.last[id];
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, `${JSON.stringify(this.last)}\n`);
    } catch (err) {
      console.warn('[shephrd] could not write the Stalled wake log:', (err as Error).message);
    }
  }

  private read(): Record<string, number> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object') return {};
      return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === 'number'));
    } catch {
      return {};
    }
  }
}

/** The line shown in the PA chat for a Verdict-woken turn, so it reads apart from your own turns. */
export function wakeLabel(o: Orchestrator, v: Verdict, why: string): string {
  return `Status check woke the PA (unprompted): **${o.name}** (\`${o.id}\`) is ${verdictLine(v)}. ${why}`;
}

function digestBlock(digest: Record<string, string>): string {
  return Object.entries(digest)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

/** Needs-you / Run-done: ask for the Update's text only. The template is the fallback and the PA's starting point. */
export function updatePrompt(o: Orchestrator, v: Verdict, template: string, detail: string | null): string {
  return [
    `A Status check found the Orchestrator "${o.name}" (tab ${o.id}, Lead pane ${o.leadPaneId}) ${verdictLine(v)}.`,
    'Write the text of the Update Shephrd will post in the Group chat for it: one or two short sentences saying what happened and, for Needs-you, what the user is being asked. Plain Markdown, no heading, no preamble, not addressed to anyone.',
    'Reply with the Update text only. Use no tools: do not call post_update (Shephrd posts your reply), and do not message the Orchestrator.',
    `Template it replaces: ${template}`,
    detail ? `What the Lead agent last showed:\n\`\`\`\n${detail}\n\`\`\`` : 'The Lead agent showed nothing readable.',
  ].join('\n\n');
}

/** Stalled: the Orchestrator's digest, its Verdict and the Standing instructions; it may send one Revive request. */
export function stalledPrompt(o: Orchestrator, v: Verdict, digest: Record<string, string>, standingInstructions: string): string {
  return [
    `A Status check found the Orchestrator "${o.name}" (tab ${o.id}, Lead pane ${o.leadPaneId}) ${verdictLine(v)}: a Fleet run is active but nothing has moved for 30 minutes or more.`,
    `Its digest:\n\`\`\`\n${digestBlock(digest)}\n\`\`\``,
    `Your Standing instructions:\n${standingInstructions}`,
    'Decide whether it needs a Revive request. You may read its pane with read_pane first. If it does, and you have not sent this Orchestrator a Revive request or a nudge in the last hour, send exactly one with send_revive_request; Shephrd announces it in the Group chat. Send it nothing else, and never answer a blocked prompt.',
    'Shephrd wakes you for a Stalled Orchestrator at most once an hour. Reply in one or two short sentences: what you did and why.',
  ].join('\n\n');
}

/** The PA's reply as Update text, or null when it gave nothing usable. */
export function updateText(reply: string): string | null {
  let t = reply.trim();
  if (!t || /^_\((no reply|cancelled)\)_$/.test(t)) return null;
  // A reply that quotes its whole answer.
  t = t.replace(/^(["“])([\s\S]*)["”]$/, '$2').trim();
  if (t.length > MAX_UPDATE_CHARS) t = `${t.slice(0, MAX_UPDATE_CHARS - 1)}…`;
  return t || null;
}
