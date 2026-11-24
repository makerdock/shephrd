import { createHash } from 'node:crypto';
import type { AttentionPr, Orchestrator, RequestRecord, Standup, StandupPr, WorkspaceAgentState } from '@shephrd/shared';
import { redact, redactDeep } from '../redact.ts';
import { db } from '../store/db.ts';
import { askHaiku } from './cheap-model.ts';
import { redactForeignPrs } from './health.ts';
import { stillRunning } from './phase.ts';
import { refWorkspace, scopePrs } from './scope.ts';

/**
 * Standups for the Overview page: one short update per active agent, in its own voice — **done since the last
 * standup** (the last `WINDOW_MS`, 24 h), **doing now**, **blocked / needs you** — for each running Workspace agent and
 * each live Project/Session (`GET /api/standups`).
 *
 * - Facts per agent (`projectFacts`, `workspaceAgentFacts`): the plan's todos with their `completedAt`, its reports to
 *   the Workspace agent (memory `report` rows), PRs (scoped to the Workspace's repo), the blocked prompt or approval,
 *   `stillRunning`, recent activity and the last reply's tail; for the Workspace agent, its requests and their status.
 * - A fingerprint of those facts (activity lines and times left out, so a busy agent doesn't regenerate on every
 *   tool call). Unchanged and younger than `REFRESH_MS` (30 min) → the stored words are reused, no model call.
 * - Regeneration: one tool-less Haiku turn (`summarizeWithHaiku`), at most `MAX_PARALLEL` at once and never more than
 *   once per `MIN_GAP_MS` per agent. A failed or unreadable answer stores the facts-only card (`factsOnly`, `source:
 *   'facts'`) under the same fingerprint, so a broken model is retried at the next refresh, not on every request.
 * - A request waits up to `budgetMs` (8 s) for its regenerations, then answers with what's there (the stale words, or
 *   the facts-only card for a new agent). When they finish, the Workspace's cards go out as the SSE `standups` event.
 * - Live fields (status, needs you, PRs, last active) always come from the current facts, never the cache.
 * - Scoped: a Workspace's cards are built only from its own agents (a fact whose ref is another Workspace's is
 *   dropped), PRs outside its repo are dropped, and other repos' PR links in text (facts and model output) are
 *   redacted (`health.ts` `redactForeignPrs`).
 * - Secrets (`redact.ts`): every text fact is redacted as it is gathered, the model's prompt is redacted again
 *   (`describeFacts`), and every card served (`forWorkspace`, so the route and the SSE event) goes through
 *   `redactDeep`, the same as the router's JSON bodies and the SSE frames.
 *
 * Importable without herdr or the Agent SDK (tests): facts and the summariser are injected; `askHaiku` loads the SDK
 * only when it runs.
 */

db.exec(`CREATE TABLE IF NOT EXISTS standups (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, fingerprint TEXT NOT NULL, generated_at INTEGER NOT NULL, json TEXT NOT NULL
)`);

const MINUTE = 60_000;
/** "Since the last standup": a daily standup's window. */
export const WINDOW_MS = 24 * 60 * MINUTE;
/** Words older than this are rewritten even when the facts didn't change (times like "an hour ago" go stale). */
export const REFRESH_MS = 30 * MINUTE;
/** Never regenerate one agent's standup more often than this, however fast its facts change. */
export const MIN_GAP_MS = 2 * MINUTE;
/** Model calls at once, across Workspaces. */
const MAX_PARALLEL = 3;

export interface StandupFacts {
  /** `agent:<workspaceId>` or the Orchestrator id (`Standup.id`). */
  id: string;
  workspaceId: string;
  kind: 'workspace' | 'project';
  orchestratorId: string | null;
  name: string;
  branch: string | null;
  status: string;
  needsYou: boolean;
  /** The question it is blocked on (a parsed permission/input prompt, or the Workspace agent's approval). */
  prompt: string | null;
  stillRunning: string | null;
  /** `"Title" running, 3/7 todos merged`, or null. */
  plan: string | null;
  /** Todos merged within the window, newest first. */
  doneTodos: { title: string; at: number }[];
  runningTodos: string[];
  blockedTodos: string[];
  prs: StandupPr[];
  /** Its reports within the window (`[status] summary`), oldest first. */
  reports: { text: string; at: number }[];
  /** The Workspace agent's requests touched within the window, newest first. Empty for a Project. */
  requests: { text: string; status: RequestRecord['status'] }[];
  /** Recent activity lines, oldest first (not in the fingerprint). */
  activity: string[];
  /** The end of its last reply, or null. */
  lastReply: string | null;
  lastActiveAt: number;
}

/** The three fields a standup's words are. */
export interface StandupWords {
  done: string[];
  doing: string;
  blocked: string | null;
}

/** Facts → words, or null when the model failed (the facts-only card takes over). */
export type Summarizer = (facts: StandupFacts) => Promise<StandupWords | null>;

// ---- Facts --------------------------------------------------------------------------------

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The end of a reply (where it says where it is), without markdown noise. */
function tail(text: string, n = 360): string {
  const t = text.replace(/```[\s\S]*?```/g, '').replace(/[#*_`>]/g, '').replace(/\n{2,}/g, '\n').trim();
  return t.length > n ? `…${t.slice(-(n - 1))}` : t;
}

/** `"Name" (wH:t1) reports [pr-opened]: Opened #12 — needs: …` → `[pr-opened] Opened #12 — needs: …`. */
export function reportText(memory: string): string {
  const m = memory.match(/reports (\[[^\]]*\]): ([\s\S]*)$/);
  return oneLine(m ? `${m[1]} ${m[2]}` : memory).replace(/ \(request [\w-]+\)$/, '');
}

const toPr = (p: AttentionPr): StandupPr => ({ url: p.url, number: p.number, state: p.state, checks: p.checks });

export interface ProjectSources {
  /** PRs linked to the Project and the blocked prompt's question (`Attention.shipFacts`). */
  ship: (o: Orchestrator) => Promise<{ prs: AttentionPr[]; prompt: string | null }>;
  /** Its `report` memory rows since `since` (`ledger.ts` `memoriesOf`). */
  reports: (orchestratorId: string, workspaceId: string, since: number) => { text: string; ts: number }[];
  /** `Activity.recent` within `sinceMs`. */
  activity: (orchestratorId: string, sinceMs: number) => { at: number; who: string; text: string }[];
  /** `Fleet.lastMessage`. */
  lastMessage: (paneId: string) => Promise<string | null>;
  /** The Workspace's repos (`scope.ts` `workspaceRepos`). Empty: no remote, so no PR is its own. */
  repos: ReadonlySet<string>;
}

/** Everything a Project/Session's standup reads. */
export async function projectFacts(o: Orchestrator, src: ProjectSources, now = Date.now()): Promise<StandupFacts> {
  const since = now - WINDOW_MS;
  const clean = (s: string) => redact(redactForeignPrs(s, src.repos));
  const ship = await src.ship(o).catch(() => ({ prs: [] as AttentionPr[], prompt: null }));
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId);
  const raw = lead ? await src.lastMessage(o.leadPaneId).catch(() => null) : null;
  const todos = o.plan?.waves.flatMap((w) => w.todos) ?? [];
  const merged = todos.filter((t) => t.status === 'merged');
  return {
    id: o.id,
    workspaceId: o.workspaceId,
    kind: 'project',
    orchestratorId: o.id,
    name: clean(o.name),
    branch: o.session?.branch ? clean(o.session.branch) : null,
    status: o.status,
    needsYou: o.needsYou,
    prompt: ship.prompt ? clean(ship.prompt) : null,
    stillRunning: stillRunning(o),
    plan: o.plan ? `"${o.plan.title}" ${o.plan.status}, ${merged.length}/${todos.length} todos merged` : null,
    doneTodos: merged
      .filter((t) => (t.completedAt ?? 0) >= since)
      .map((t) => ({ title: clean(t.title), at: t.completedAt ?? 0 }))
      .sort((a, b) => b.at - a.at),
    runningTodos: todos.filter((t) => t.status === 'running' || t.status === 'review').map((t) => clean(`${t.title}${t.detail ? ` (${t.detail})` : ''}`)),
    blockedTodos: todos.filter((t) => t.status === 'blocked' || t.status === 'failed').map((t) => clean(`${t.title}${t.detail ? ` (${t.detail})` : ''}`)),
    prs: scopePrs(ship.prs, src.repos).map(toPr),
    reports: src.reports(o.id, o.workspaceId, since).map((r) => ({ text: clean(reportText(r.text)), at: r.ts })),
    requests: [],
    activity: src.activity(o.id, WINDOW_MS).slice(-12).map((l) => `${l.who}: ${clean(l.text)}`),
    lastReply: raw ? clean(tail(raw)) : null,
    lastActiveAt: Math.max(o.lastActivityAt, lead?.lastActivityAt ?? 0),
  };
}

export interface WorkspaceAgentSources {
  /** The Workspace's request ledger (`ledger.ts` `listRequests`). */
  requests: (workspaceId: string) => RequestRecord[];
  /** The text of its last reply, or null (its transcript). */
  lastReply: (workspaceId: string) => Promise<string | null>;
  repos: ReadonlySet<string>;
}

/** The Workspace agent counts as active when it has ever started (a session) and isn't off. */
export const workspaceAgentActive = (a: WorkspaceAgentState) => a.status !== 'off' || !!a.sessionId;

/** Everything the Workspace agent's standup reads. */
export async function workspaceAgentFacts(a: WorkspaceAgentState, src: WorkspaceAgentSources, now = Date.now()): Promise<StandupFacts> {
  const since = now - WINDOW_MS;
  const clean = (s: string) => redact(redactForeignPrs(s, src.repos));
  const reqs = src.requests(a.workspaceId).filter((r) => r.workspaceId === a.workspaceId && r.updatedAt >= since);
  const raw = await src.lastReply(a.workspaceId).catch(() => null);
  const prs = reqs.flatMap((r) => r.prs).filter((p, i, all) => all.findIndex((q) => q.url === p.url) === i);
  return {
    id: `agent:${a.workspaceId}`,
    workspaceId: a.workspaceId,
    kind: 'workspace',
    orchestratorId: null,
    name: 'Workspace agent',
    branch: null,
    status: a.status,
    needsYou: !!a.approval || a.status === 'waiting',
    prompt: a.approval ? clean(a.approval.question) : null,
    stillRunning: a.status === 'working' ? 'working on a turn' : a.queued ? `${a.queued} reports queued for its next turn` : null,
    plan: null,
    doneTodos: [],
    runningTodos: [],
    blockedTodos: [],
    // The ledger only links PRs in the Workspace's repo; the URL check below keeps it that way.
    prs: scopePrs(
      prs.map((p) => ({ url: p.url, number: p.number, state: 'open', checks: null }) as AttentionPr),
      src.repos,
    ).map((p) => ({ url: p.url, number: p.number, state: p.state, checks: null })),
    reports: [],
    requests: reqs.sort((x, y) => y.updatedAt - x.updatedAt).slice(0, 8).map((r) => ({ text: clean(clip(oneLine(r.text), 160)), status: r.status })),
    activity: [],
    lastReply: raw ? clean(tail(raw)) : null,
    lastActiveAt: a.lastActivityAt,
  };
}

/** What the words depend on. Activity lines and times are left out: they change on every tool call. */
export function fingerprint(f: StandupFacts): string {
  const key = JSON.stringify([
    f.kind,
    f.name,
    f.status,
    f.needsYou,
    f.prompt,
    f.stillRunning,
    f.plan,
    f.doneTodos.map((t) => t.title),
    f.runningTodos,
    f.blockedTodos,
    f.prs.map((p) => [p.url, p.state, p.checks]),
    f.reports.map((r) => r.text),
    f.requests.map((r) => [r.text, r.status]),
    f.lastReply,
  ]);
  return createHash('sha1').update(key).digest('hex').slice(0, 16);
}

/** The facts as the model reads them. */
export function describeFacts(f: StandupFacts): string {
  return redact(describeFactsRaw(f));
}

function describeFactsRaw(f: StandupFacts): string {
  const prs = f.prs.map((p) => `#${p.number ?? p.url} ${p.state}${p.checks ? `, checks ${p.checks}` : ''}`);
  return [
    f.kind === 'workspace'
      ? `The Workspace agent (the supervisor of this repo's Sessions). Status: ${f.status}.`
      : `Project/Session "${f.name}"${f.branch ? ` on ${f.branch}` : ''}. Lead status: ${f.status}${f.needsYou ? ', blocked on the user' : ''}.`,
    f.prompt ? `Waiting on the user for: ${f.prompt}` : null,
    `Still running: ${f.stillRunning ?? 'no'}`,
    f.plan ? `Plan: ${f.plan}` : null,
    f.doneTodos.length ? `Todos merged in the last 24 h: ${f.doneTodos.map((t) => t.title).join('; ')}` : null,
    f.runningTodos.length ? `Todos in progress: ${f.runningTodos.join('; ')}` : null,
    f.blockedTodos.length ? `Todos blocked or failed: ${f.blockedTodos.join('; ')}` : null,
    `PRs: ${prs.join('; ') || 'none'}`,
    f.reports.length ? `Its reports in the last 24 h (oldest first):\n${f.reports.map((r) => `- ${r.text}`).join('\n')}` : null,
    f.requests.length ? `Requests it handled in the last 24 h (newest first):\n${f.requests.map((r) => `- [${r.status}] ${r.text}`).join('\n')}` : null,
    f.activity.length ? `Recent activity (oldest first):\n${f.activity.join('\n')}` : null,
    `Its last reply ends:\n${f.lastReply ?? '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ---- Words ----------------------------------------------------------------------------------

const prLabel = (p: StandupPr) => `PR #${p.number ?? p.url}`;

/** The card built from the facts alone: what's shown when the model failed, or until it answers. */
export function factsOnly(f: StandupFacts): StandupWords {
  const done: string[] = [
    ...f.doneTodos.map((t) => `Finished ${t.title}`),
    ...f.prs.filter((p) => p.state === 'merged').map((p) => `Merged ${prLabel(p)}`),
    ...f.requests.filter((r) => r.status === 'done' || r.status === 'review').map((r) => `Handed off: ${r.text}`),
    ...[...f.reports].reverse().filter((r) => /^\[(done|pr-opened)\]/.test(r.text)).map((r) => r.text.replace(/^\[[^\]]*\]\s*/, '')),
  ];
  const open = f.prs.filter((p) => p.state === 'open' || p.state === 'draft');
  const inFlight = f.requests.filter((r) => r.status === 'in-progress' || r.status === 'open');
  const doing =
    f.runningTodos[0] ??
    f.stillRunning ??
    (f.status === 'working' ? (f.activity.at(-1)?.replace(/^\w+: /, '') ?? 'Working') : null) ??
    (inFlight[0] ? `Supervising: ${inFlight[0].text}` : null) ??
    (open[0] ? `Waiting for review on ${prLabel(open[0])}` : null) ??
    'Idle';
  const failing = f.prs.find((p) => p.checks === 'failing' && p.state !== 'merged' && p.state !== 'closed');
  const blocked = f.prompt ?? f.blockedTodos[0] ?? (failing ? `${prLabel(failing)} has failing checks` : null) ?? (f.needsYou ? 'Waiting on you' : null);
  return { done: done.slice(0, 4).map((s) => clip(oneLine(s), 140)), doing: clip(oneLine(doing), 160), blocked: blocked ? clip(oneLine(blocked), 200) : null };
}

/** The model's reply, possibly in a code fence or with words around it. Null when it isn't usable. */
export function readWords(text: string): StandupWords | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (typeof j.doing !== 'string' || !j.doing.trim()) return null;
    const done = Array.isArray(j.done) ? j.done.filter((d: unknown): d is string => typeof d === 'string' && !!d.trim()) : [];
    const blocked = typeof j.blocked === 'string' && j.blocked.trim() && !/^(none|nothing|null|n\/a)\.?$/i.test(j.blocked.trim()) ? j.blocked : null;
    return {
      done: done.slice(0, 4).map((d: string) => clip(oneLine(d), 140)),
      doing: clip(oneLine(j.doing), 160),
      blocked: blocked ? clip(oneLine(blocked), 200) : null,
    };
  } catch {
    return null;
  }
}

/** One tool-less Haiku turn (`cheap-model.ts`). Null on any failure (the facts-only card takes over). */
export const summarizeWithHaiku: Summarizer = async (facts) => {
  let out = '';
  try {
    out = await askHaiku(
      `Write a standup update as this coding agent, in its own voice (first person, plain words, no filler). ` +
        `Use ONLY the facts below; never invent work, PRs or numbers. Answer ONLY with JSON: ` +
        `{"done": ["<what I finished in the last 24 h, one short line each, newest first, at most 3>"], "doing": "<what I'm doing now, one short line>", "blocked": "<what's in my way or what I need from the user, one short line, or null>"}.\n` +
        `"done" may be empty. Name a PR by its number. Keep every line under 100 characters.\n\n` +
        describeFacts(facts),
    );
  } catch (err) {
    console.error('[standups] model call failed:', (err as Error).message);
    return null;
  }
  return readWords(out);
};

// ---- Cache and generation -------------------------------------------------------------------

interface Row {
  id: string;
  workspaceId: string;
  fingerprint: string;
  generatedAt: number;
  words: StandupWords;
  source: Standup['source'];
}

function readRow(id: string): Row | null {
  const r = db.prepare(`SELECT json FROM standups WHERE id = ?`).get(id) as { json: string } | undefined;
  return r ? (JSON.parse(r.json) as Row) : null;
}

const saveRow = (r: Row) =>
  db.prepare(`INSERT OR REPLACE INTO standups (id, workspace_id, fingerprint, generated_at, json) VALUES (?, ?, ?, ?, ?)`).run(r.id, r.workspaceId, r.fingerprint, r.generatedAt, JSON.stringify(r));

/** The card: the stored (or facts-only) words plus the live fields from the current facts. */
function card(f: StandupFacts, words: StandupWords, source: Standup['source'], generatedAt: number): Standup {
  return {
    id: f.id,
    workspaceId: f.workspaceId,
    kind: f.kind,
    orchestratorId: f.orchestratorId,
    name: f.name,
    branch: f.branch,
    status: f.status,
    needsYou: f.needsYou,
    done: words.done,
    doing: words.doing,
    blocked: words.blocked,
    prs: f.prs,
    lastActiveAt: f.lastActiveAt,
    generatedAt,
    source,
  };
}

/** Whether a fact belongs to the Workspace: its own id, and (for a tab) a herdr ref of the same Workspace. */
const ownFact = (f: StandupFacts, workspaceId: string) =>
  f.workspaceId === workspaceId && (f.orchestratorId === null ? f.id === `agent:${workspaceId}` : (refWorkspace(f.orchestratorId) ?? workspaceId) === workspaceId);

export interface StandupDeps {
  summarize: Summarizer;
  /** A Workspace's regenerated cards, after the response that started them went out (the SSE `standups` event). */
  emit?: (workspaceId: string, standups: Standup[]) => void;
  now?: () => number;
}

export interface StandupResult {
  standups: Standup[];
  /** Model calls started by this call (tests). */
  modelCalls: number;
}

/** Order: waiting on you first, then the most recently active; the Workspace agent breaks ties. */
export const byPriority = (a: Standup, b: Standup) =>
  Number(b.needsYou) - Number(a.needsYou) || b.lastActiveAt - a.lastActiveAt || Number(b.kind === 'workspace') - Number(a.kind === 'workspace');

export class Standups {
  private deps: StandupDeps;
  /** Regenerations in flight by agent id (one at a time per agent). */
  private inflight = new Map<string, Promise<void>>();
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(deps: StandupDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** At most `MAX_PARALLEL` model calls at once. */
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_PARALLEL) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  private regenerate(f: StandupFacts, fp: string): Promise<void> {
    const running = this.inflight.get(f.id);
    if (running) return running;
    const p = this.slot(async () => {
      // The model only sees facts that were scoped and redacted already; `cards` redacts its words once more.
      const words = await this.deps.summarize(f).catch(() => null);
      saveRow({
        id: f.id,
        workspaceId: f.workspaceId,
        fingerprint: fp,
        generatedAt: this.now(),
        words: words ?? factsOnly(f),
        source: words ? 'model' : 'facts',
      });
    }).finally(() => this.inflight.delete(f.id));
    this.inflight.set(f.id, p);
    return p;
  }

  /** The cards as the cache has them now (facts-only for an agent with no row yet). */
  private cards(facts: StandupFacts[], foreign: (s: string) => string): Standup[] {
    return facts.map((f) => {
      const row = readRow(f.id);
      const words = row && row.workspaceId === f.workspaceId ? row.words : factsOnly(f);
      const clean = { done: words.done.map(foreign), doing: foreign(words.doing), blocked: words.blocked ? foreign(words.blocked) : null };
      // Secrets never leave in a card, whatever the cache or the model wrote (redact.ts).
      return redactDeep(row && row.workspaceId === f.workspaceId ? card(f, clean, row.source, row.generatedAt) : card(f, clean, 'facts', this.now()));
    });
  }

  /**
   * One Workspace's standups. Fresh cards come from the cache; the rest are regenerated (awaited up to `budgetMs`,
   * then answered with what's there — the stale words or the facts-only card); the finished set is emitted.
   * `repos` redacts other repos' PR links in the words, as a last line of defence for cached text.
   */
  async forWorkspace(workspaceId: string, all: StandupFacts[], opts: { budgetMs?: number; repos?: ReadonlySet<string> } = {}): Promise<StandupResult> {
    const facts = all.filter((f) => ownFact(f, workspaceId));
    const foreign = (s: string) => (opts.repos ? redactForeignPrs(s, opts.repos) : s);
    const now = this.now();
    const pending: Promise<void>[] = [];
    for (const f of facts) {
      const fp = fingerprint(f);
      const row = readRow(f.id);
      const mine = row && row.workspaceId === workspaceId ? row : null;
      const fresh = mine && mine.fingerprint === fp && now - mine.generatedAt < REFRESH_MS;
      const tooSoon = mine && now - mine.generatedAt < MIN_GAP_MS;
      if (fresh || tooSoon) continue;
      pending.push(this.regenerate(f, fp));
    }
    // Agents that went away lose their rows.
    const live = new Set(facts.map((f) => f.id));
    for (const r of db.prepare(`SELECT id FROM standups WHERE workspace_id = ?`).all(workspaceId) as { id: string }[]) {
      if (!live.has(r.id)) db.prepare(`DELETE FROM standups WHERE id = ?`).run(r.id);
    }
    if (pending.length) {
      const all = Promise.all(pending);
      // Every client (the Mac and the phone) gets the new words once they're written, not only the one that asked.
      void all.then(() => this.deps.emit?.(workspaceId, this.cards(facts, foreign).sort(byPriority)));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, opts.budgetMs ?? 8000)))]);
      clearTimeout(timer);
    }
    return { standups: this.cards(facts, foreign).sort(byPriority), modelCalls: pending.length };
  }
}
