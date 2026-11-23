import type { ClosePreview, ClosePreviewFacts, ClosePreviewSummaryStatus, Orchestrator } from '@shephrd/shared';

/**
 * The close button's preview: whether closing a tab needs a confirmation, the facts that decide it, and an optional AI
 * summary of what's left. Pure: the caller (`workspace-agent/sessions.ts` `closePreview`) reads git, herdr and the
 * model and hands the results in, so this file has no I/O and is unit-tested (`close-preview.test.ts`).
 *
 * The facts come from real state only. The model writes the summary's prose and nothing else; it is told not to state
 * counts or branch names, and the app shows the facts beside it from `facts`.
 */

/** What closing a Session's worktree would drop, as read by `sessions.ts` `unsavedFacts`. */
export interface UnsavedFacts {
  /** git could read the checkout. An unreadable worktree counts as lossy: nothing says it is safe. */
  readable: boolean;
  uncommitted: number;
  /** Commits not on the upstream; with no upstream, commits on no remote at all. */
  unpushed: number;
  /** The branch has no upstream. Not a loss by itself: the branch is kept on close. */
  noUpstream: boolean;
}

/** `UnsavedFacts` in words, as `closeSession` reports a refusal. Empty means everything is on the remote. */
export function describeUnsaved(u: UnsavedFacts): string[] {
  if (!u.readable) return ['not a readable git checkout'];
  const out: string[] = [];
  if (u.uncommitted) out.push(`${u.uncommitted} uncommitted file${u.uncommitted === 1 ? '' : 's'}`);
  if (u.unpushed) out.push(`${u.unpushed} unpushed commit${u.unpushed === 1 ? '' : 's'}${u.noUpstream ? ' (branch not pushed)' : ''}`);
  return out;
}

export const isLossy = (u: UnsavedFacts | null) => !!u && describeUnsaved(u).length > 0;

export interface PreviewInput {
  o: Orchestrator;
  branch: string | null;
  /** Read only for a Session in its own worktree; null otherwise (closing never touches the primary checkout). */
  git: UnsavedFacts | null;
  /** `phase.ts` `stillRunning(o)`: why the work is still under way although the lead may be idle, or null. */
  running: string | null;
}

/** Workers that are still live: working, or waiting on you. Idle or finished ones lose nothing when stopped. */
export const liveWorkers = (o: Orchestrator) => o.spawned.filter((w) => w.status === 'working' || w.status === 'blocked');

/** The reported plan while it is under way, in words ("Share links: running, 3/8 merged"); null otherwise. */
export function planProgress(o: Orchestrator): string | null {
  const p = o.plan;
  if (!p || (p.status !== 'planning' && p.status !== 'running')) return null;
  const todos = p.waves.flatMap((w) => w.todos);
  const merged = todos.filter((t) => t.status === 'merged').length;
  return `${p.title}: ${p.status}${todos.length ? `, ${merged}/${todos.length} merged` : ''}`;
}

/** The facts and the decision, without a summary (`summaryStatus: 'skipped'`). */
export function previewFacts(input: PreviewInput, now = Date.now()): ClosePreview {
  const { o, git, running } = input;
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId) ?? o.agents[0];
  const working = lead?.status === 'working';
  const waiting = o.needsYou;
  const workers = liveWorkers(o).length;
  const lossy = isLossy(git);

  const reasons: string[] = [];
  if (working) reasons.push('working right now');
  if (waiting) reasons.push('waiting on your answer');
  // stillRunning names live Workers, a fleet-run tag, or a plan in progress (first match).
  if (running) reasons.push(running);
  else if (workers) reasons.push(`${workers} live Worker${workers === 1 ? '' : 's'}`);
  if (git) reasons.push(...describeUnsaved(git));

  const facts: ClosePreviewFacts = {
    branch: input.branch,
    uncommitted: git?.readable ? git.uncommitted : 0,
    unpushed: git?.readable ? git.unpushed : 0,
    workers,
    plan: planProgress(o),
    working,
    waiting,
    gitRead: !!git?.readable,
  };
  return { orchestratorId: o.id, active: reasons.length > 0, reasons, facts, lossy, summary: null, summaryStatus: 'skipped', checkedAt: now };
}

/** How long the close sheet waits on the model before it shows the facts alone. */
export const SUMMARY_BUDGET_MS = 3_000;

/**
 * Add the AI summary to an active preview, within `budgetMs`. A model that fails, replies with nothing usable or takes
 * too long leaves the facts-only preview (`failed` / `timeout`); closing never waits on it. An idle preview never asks.
 */
export async function withSummary(
  base: ClosePreview,
  summarize: () => Promise<string | null>,
  budgetMs = SUMMARY_BUDGET_MS,
): Promise<ClosePreview> {
  if (!base.active) return base;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), budgetMs);
  });
  let status: ClosePreviewSummaryStatus;
  let summary: string | null = null;
  try {
    const out = await Promise.race([summarize().then((s) => ({ s })), timeout]);
    if (out === 'timeout') status = 'timeout';
    else {
      summary = out.s ? readSummary(out.s) : null;
      status = summary ? 'ready' : 'failed';
    }
  } catch {
    status = 'failed';
  } finally {
    clearTimeout(timer);
  }
  return { ...base, summary, summaryStatus: status };
}

/** The model's reply as 2–4 plain lines: fences, bullets and blank lines dropped, each line capped. Null when empty. */
export function readSummary(text: string): string | null {
  let lines = text
    .replace(/```[a-z]*\n?|```/g, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(/\*\*/g, '').trim())
    .filter(Boolean);
  // One paragraph despite the instructions: one sentence per line.
  if (lines.length === 1) lines = lines[0]!.split(/(?<=[.!?])\s+(?=[A-Z])/).map((l) => l.trim()).filter(Boolean);
  lines = lines
    .slice(0, 4)
    .map((l) => (l.length > 220 ? `${l.slice(0, 219)}…` : l));
  return lines.length ? lines.join('\n') : null;
}

/** The one tool-less Haiku turn's prompt: the facts it may refer to and the Session's context (routines' reader). */
export function summaryPrompt(name: string, preview: ClosePreview, context: string): string {
  return (
    `The user is about to close the coding-agent session "${name}". Write 2 to 4 short plain lines (one sentence each, under 110 characters, ` +
    `each on its own line), no bullets, no headings, and don't repeat the session's name: ` +
    `what it was doing, what is unfinished, and what closing it now would lose. Be concrete about the work (features, files, steps), ` +
    `but do NOT state counts of files or commits, branch names or numbers of workers — those facts are shown separately. ` +
    `If nothing is unfinished, say so in one line.\n\n` +
    `Why closing needs a confirmation: ${preview.reasons.join('; ') || 'nothing'}\n\n` +
    `Context:\n${context.slice(-7000)}`
  );
}
