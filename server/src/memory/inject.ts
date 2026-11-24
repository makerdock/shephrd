import type { MemoryHit } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { importanceWeight, recallAsync, recencyWeight, withSchemaRetry } from './memory.ts';

/**
 * What memory goes into an agent's context, under a tight budget.
 *
 * - `agentMemoryBlock(prompt, ws)`: the Workspace agent's per-turn block (in `<shephrd-context>`): up to
 *   `PROFILE_MAX` standing preferences (Supermemory's "profile": the user's durable likes and rules, whatever the
 *   message), then the memories relevant to this message above `AGENT_MIN_RELEVANCE`. At most `AGENT_BUDGET` chars
 *   (~450 tokens); nothing when nothing clears the bar.
 * - `sessionMemoryBlock(query, ws, exclude)`: a few related memories for a new Session's brief (`SESSION_BUDGET`
 *   chars), so a Session starts knowing what was decided and delivered before.
 *
 * Preferences that came from the playbook (ref `playbook:…`) are left out of the profile: the playbook is already in
 * the agent's system prompt.
 */

export const AGENT_BUDGET = 1800;
export const SESSION_BUDGET = 1200;
export const AGENT_MIN_RELEVANCE = 0.2;
export const SESSION_MIN_RELEVANCE = 0.25;
export const PROFILE_MAX = 3;

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);

export function hitLine(h: Pick<MemoryHit, 'kind' | 'ref' | 'ts' | 'text'>, max = 220): string {
  const t = h.text.replace(/\s+/g, ' ').trim();
  return `- [${h.kind} · ${day(h.ts)}${h.ref ? ` · ${h.ref}` : ''}] ${t.length > max ? `${t.slice(0, max - 1)}…` : t}`;
}

/** Add lines while they fit the budget; returns the lines that fit. */
export function fit(lines: string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > budget) break;
    out.push(l);
    used += l.length + 1;
  }
  return out;
}

/** The user's standing preferences in a Workspace (and global ones), strongest first. */
export function profile(workspaceId: string, max = PROFILE_MAX, now = Date.now()): MemoryHit[] {
  const rows = withSchemaRetry(() => db
    .prepare(
      `SELECT x.id, x.kind, x.ref, x.ts, x.importance, x.workspace_id, m.text FROM memory_meta x JOIN memory m ON m.rowid = x.id
       WHERE x.workspace_id IN (?, '') AND x.status = 'active' AND x.kind = 'preference' AND x.importance >= 0.8 AND x.ref NOT LIKE 'playbook:%'
       ORDER BY x.ts DESC LIMIT 200`,
    )
    .all(workspaceId)) as { id: number; kind: 'preference'; ref: string; ts: number; importance: number; workspace_id: string; text: string }[];
  return rows
    .map((r) => {
      const score = importanceWeight(Number(r.importance)) * recencyWeight('preference', (now - Number(r.ts)) / 86_400_000);
      return { kind: r.kind, ref: r.ref, workspaceId: r.workspace_id, text: r.text, ts: Number(r.ts), score, importance: Number(r.importance) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
}

/** The Workspace agent's memory block for one user message, or '' when there is nothing worth the tokens. */
export async function agentMemoryBlock(prompt: string, workspaceId: string, opts: { budget?: number; now?: number } = {}): Promise<string> {
  const budget = opts.budget ?? AGENT_BUDGET;
  // Stale memories are for the recall tool, not for every turn.
  const relevant = prompt.trim() ? await recallAsync(prompt, workspaceId, 8, { minRelevance: AGENT_MIN_RELEVANCE, activeOnly: true, now: opts.now }) : [];
  const shown = new Set(relevant.map((h) => `${h.ref}\u0000${h.text}`));
  const prefs = profile(workspaceId, PROFILE_MAX, opts.now).filter((p) => !shown.has(`${p.ref}\u0000${p.text}`));
  if (!relevant.length && !prefs.length) return '';
  const lines = ['## Memory (local, long-term; best first; verify before acting on old facts)'];
  if (prefs.length) lines.push('Standing preferences:', ...prefs.map((p) => hitLine(p, 200)));
  if (relevant.length) lines.push('Related to this message:', ...relevant.map((h) => hitLine(h)));
  const kept = fit(lines, budget);
  // A sub-heading with nothing under it is noise.
  while (kept.length > 1 && !kept.at(-1)!.startsWith('- ')) kept.pop();
  return kept.length > 1 ? kept.join('\n') : '';
}

/** A short memory section for a new Session's brief, or '' when nothing relevant is known. */
export async function sessionMemoryBlock(query: string, workspaceId: string, exclude: string[] = [], opts: { budget?: number; now?: number } = {}): Promise<string> {
  const budget = opts.budget ?? SESSION_BUDGET;
  const hits = await recallAsync(query, workspaceId, 6, { minRelevance: SESSION_MIN_RELEVANCE, exclude, activeOnly: true, now: opts.now });
  if (!hits.length) return '';
  const head = "Shephrd's memory of related earlier work (local; check it against the code before relying on it):";
  const lines = fit([head, ...hits.map((h) => hitLine(h, 200))], budget);
  return lines.length > 1 ? `\n\n${lines.join('\n')}` : '';
}
