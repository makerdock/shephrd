import { createHash } from 'node:crypto';
import type { AttentionPr, Orchestrator, RequestRecord, Standup, StandupPr, WorkspaceAgentState } from '@shephrd/shared';
import { redact, redactDeep } from '../redact.ts';
import { db } from '../store/db.ts';
import { askHaiku } from './cheap-model.ts';
import { redactForeignPrs } from './health.ts';
import { stillRunning } from './phase.ts';
import { refWorkspace, scopePrs } from './scope.ts';

/**
 * Standups for the Overview page: one short update per project (Workspace folder), written about the project as a
 * whole — **done since the last standup** (the last `WINDOW_MS`, 24 h: merged PRs and delivered work), **doing now**,
 * **needs you / blocked**, **next** — for each Workspace with live agents or delivered work (`GET /api/standups`).
 *
 * - Facts per agent (`projectFacts`, `workspaceAgentFacts`): the plan's todos with their `completedAt`, its reports to
 *   the Workspace agent (memory `report` rows), PRs (scoped to the Workspace's repo), the blocked prompt or approval,
 *   `stillRunning`, recent activity and the last reply's tail. Per Workspace (`WorkspaceFacts`): every agent's facts
 *   plus the ledger's requests touched in the window (so a Session that merged and closed still counts as done).
 * - A fingerprint of those facts (activity lines and times left out, so a busy agent doesn't regenerate on every
 *   tool call). Unchanged and younger than `REFRESH_MS` (30 min) → the stored words are reused, no model call.
 * - Regeneration: one tool-less Haiku turn per Workspace (`summarizeWithHaiku`), at most `MAX_PARALLEL` at once and
 *   never more than once per `MIN_GAP_MS` per Workspace. A failed or unreadable answer stores the facts-only card
 *   (`factsOnly`, `source: 'facts'`) under the same fingerprint, so a broken model is retried at the next refresh, not
 *   on every request.
 * - A request waits up to `budgetMs` (8 s; `STALE_BUDGET_MS`, 1.5 s, when stale words exist to answer with) for its regeneration, then answers with what's there (the stale words, or
 *   the facts-only card for a new one). When it finishes, the Workspace's card goes out as the SSE `standups` event.
 * - Live fields (needs you, agents, PRs, last active) always come from the current facts, never the cache.
 * - Scoped: a Workspace's card is built only from its own agents (a fact whose ref is another Workspace's is
 *   dropped) and requests, PRs outside its repo are dropped, and other repos' PR links in text (facts and model
 *   output) are redacted (`health.ts` `redactForeignPrs`).
 * - Secrets (`redact.ts`): every text fact is redacted as it is gathered, the model's prompt is redacted again
 *   (`describeFacts`), and every card served (`forWorkspace`, so the route and the SSE event) goes through
 *   `redactDeep`, the same as the router's JSON bodies and the SSE frames.
 *
 * Importable without herdr or the Agent SDK (tests): facts and the summariser are injected; `askHaiku` loads the SDK
 * only when it runs.
 */

// The per-agent cache (one row per agent) is gone: one row per Workspace now.
db.exec(`DROP TABLE IF EXISTS standups`);
db.exec(`CREATE TABLE IF NOT EXISTS workspace_standups (
  workspace_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, generated_at INTEGER NOT NULL, json TEXT NOT NULL
)`);

const MINUTE = 60_000;
/** "Since the last standup": a daily standup's window. */
export const WINDOW_MS = 24 * 60 * MINUTE;
/** Words older than this are rewritten even when the facts didn't change (times like "an hour ago" go stale). */
export const REFRESH_MS = 30 * MINUTE;
/** Never regenerate one Workspace's standup more often than this, however fast its facts change. */
export const MIN_GAP_MS = 2 * MINUTE;
/** A request that already has stale words to answer with waits this long for the rewrite; the SSE `standups` event delivers it (the Mac cancels slower requests, which showed as ~4.6 s aborts). */
export const STALE_BUDGET_MS = 1500;
/** Model calls at once, across Workspaces. */
const MAX_PARALLEL = 3;
/** Lines per section, in the model's words and in the facts-only card. */
const MAX_LINES = { done: 5, doing: 4, blocked: 3, next: 3 } as const;

/** One agent's facts: the Workspace agent or a live Project/Session. Rolled up into its Workspace's standup. */
export interface StandupFacts {
  /** `agent:<workspaceId>` or the Orchestrator id. */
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
  /** Todos not started yet, in plan order (what comes next). */
  queuedTodos: string[];
  prs: StandupPr[];
  /** Its reports within the window (`[status] summary`), oldest first. */
  reports: { text: string; at: number }[];
  /** Recent activity lines, oldest first (not in the fingerprint). */
  activity: string[];
  /** The end of its last reply, or null. */
  lastReply: string | null;
  lastActiveAt: number;
}

/** One request from the Workspace's ledger touched within the window: it outlives its Session (a merged, closed one). */
export interface StandupRequest {
  text: string;
  status: RequestRecord['status'];
  /** Its PR numbers (the ledger links only PRs in the Workspace's repo). */
  prs: number[];
  /** A delivered plan/ops/answer's summary, or null. */
  delivered: string | null;
  at: number;
}

/** Everything one Workspace's standup reads: every agent in it, plus its ledger. */
export interface WorkspaceFacts {
  workspaceId: string;
  agents: StandupFacts[];
  /** Newest first. */
  requests: StandupRequest[];
}

/** The four sections a standup's words are. */
export interface StandupWords {
  done: string[];
  doing: string[];
  blocked: string[];
  next: string[];
}

/** Facts → words, or null when the model failed (the facts-only card takes over). */
export type Summarizer = (facts: WorkspaceFacts) => Promise<StandupWords | null>;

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

/** Everything a Project/Session contributes to its Workspace's standup. */
export async function projectFacts(o: Orchestrator, src: ProjectSources, now = Date.now()): Promise<StandupFacts> {
  const since = now - WINDOW_MS;
  const clean = (s: string) => redact(redactForeignPrs(s, src.repos));
  const ship = await src.ship(o).catch(() => ({ prs: [] as AttentionPr[], prompt: null }));
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId);
  const raw = lead ? await src.lastMessage(o.leadPaneId).catch(() => null) : null;
  const todos = o.plan?.waves.flatMap((w) => w.todos) ?? [];
  const merged = todos.filter((t) => t.status === 'merged');
  const line = (t: { title: string; detail?: string | null }) => clean(`${t.title}${t.detail ? ` (${t.detail})` : ''}`);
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
    runningTodos: todos.filter((t) => t.status === 'running' || t.status === 'review').map(line),
    blockedTodos: todos.filter((t) => t.status === 'blocked' || t.status === 'failed').map(line),
    queuedTodos: todos.filter((t) => t.status === 'queued').map((t) => clean(t.title)),
    prs: scopePrs(ship.prs, src.repos).map(toPr),
    reports: src.reports(o.id, o.workspaceId, since).map((r) => ({ text: clean(reportText(r.text)), at: r.ts })),
    activity: src.activity(o.id, WINDOW_MS).slice(-12).map((l) => `${l.who}: ${clean(l.text)}`),
    lastReply: raw ? clean(tail(raw)) : null,
    lastActiveAt: Math.max(o.lastActivityAt, lead?.lastActivityAt ?? 0),
  };
}

export interface WorkspaceAgentSources {
  /** The text of its last reply, or null (its transcript). */
  lastReply: (workspaceId: string) => Promise<string | null>;
  repos: ReadonlySet<string>;
}

/** The Workspace agent counts as active when it has ever started (a session) and isn't off. */
export const workspaceAgentActive = (a: WorkspaceAgentState) => a.status !== 'off' || !!a.sessionId;

/** Everything the Workspace agent contributes to its Workspace's standup (its requests are `workspaceRequests`). */
export async function workspaceAgentFacts(a: WorkspaceAgentState, src: WorkspaceAgentSources): Promise<StandupFacts> {
  const clean = (s: string) => redact(redactForeignPrs(s, src.repos));
  const raw = await src.lastReply(a.workspaceId).catch(() => null);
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
    queuedTodos: [],
    prs: [],
    reports: [],
    activity: [],
    lastReply: raw ? clean(tail(raw)) : null,
    lastActiveAt: a.lastActivityAt,
  };
}

/** The Workspace's ledger requests touched within the window (cancelled ones left out), newest first, at most 10. */
export function workspaceRequests(records: RequestRecord[], workspaceId: string, repos: ReadonlySet<string>, now = Date.now()): StandupRequest[] {
  const since = now - WINDOW_MS;
  const clean = (s: string) => redact(redactForeignPrs(s, repos));
  return records
    .filter((r) => r.workspaceId === workspaceId && r.updatedAt >= since && r.status !== 'cancelled')
    .sort((x, y) => y.updatedAt - x.updatedAt)
    .slice(0, 10)
    .map((r) => ({
      text: clean(clip(oneLine(r.text), 160)),
      status: r.status,
      // The ledger only links PRs in the Workspace's repo; the URL check keeps it that way.
      prs: scopePrs(r.prs, repos).flatMap((p) => (p.number === null ? [] : [p.number])),
      delivered: r.delivery ? clean(clip(oneLine(r.delivery.summary), 200)) : null,
      at: r.updatedAt,
    }));
}

/** What one agent's part of the words depends on. Activity lines and times are left out: they change on every tool call. */
const agentKey = (f: StandupFacts) => [
  f.id,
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
  f.queuedTodos,
  f.prs.map((p) => [p.url, p.state, p.checks]),
  f.reports.map((r) => r.text),
  f.lastReply,
];

/** What the Workspace's words depend on: every agent's facts (in a stable order) and its requests. */
export function fingerprint(w: WorkspaceFacts): string {
  const key = JSON.stringify([
    [...w.agents].sort((a, b) => a.id.localeCompare(b.id)).map(agentKey),
    w.requests.map((r) => [r.text, r.status, r.prs, r.delivered]),
  ]);
  return createHash('sha1').update(key).digest('hex').slice(0, 16);
}

/** The facts as the model reads them. */
export function describeFacts(w: WorkspaceFacts): string {
  return redact(
    [
      ...w.agents.map(describeAgent),
      w.requests.length
        ? `The Workspace's requests touched in the last 24 h (newest first):\n${w.requests
            .map((r) => `- [${r.status}] ${r.text}${r.prs.length ? ` (PR ${r.prs.map((n) => `#${n}`).join(', ')})` : ''}${r.delivered ? ` — delivered: ${r.delivered}` : ''}`)
            .join('\n')}`
        : null,
    ]
      .filter(Boolean)
      .join('\n\n'),
  );
}

function describeAgent(f: StandupFacts): string {
  const prs = f.prs.map((p) => `#${p.number ?? p.url} ${p.state}${p.checks ? `, checks ${p.checks}` : ''}`);
  return [
    f.kind === 'workspace'
      ? `The Workspace agent (the supervisor of this repo's Sessions). Status: ${f.status}.`
      : `Session "${f.name}"${f.branch ? ` on ${f.branch}` : ''}. Lead status: ${f.status}${f.needsYou ? ', blocked on the user' : ''}.`,
    f.prompt ? `Waiting on the user for: ${f.prompt}` : null,
    `Still running: ${f.stillRunning ?? 'no'}`,
    f.plan ? `Plan: ${f.plan}` : null,
    f.doneTodos.length ? `Todos merged in the last 24 h: ${f.doneTodos.map((t) => t.title).join('; ')}` : null,
    f.runningTodos.length ? `Todos in progress: ${f.runningTodos.join('; ')}` : null,
    f.blockedTodos.length ? `Todos blocked or failed: ${f.blockedTodos.join('; ')}` : null,
    f.queuedTodos.length ? `Todos not started yet: ${f.queuedTodos.join('; ')}` : null,
    f.kind === 'project' ? `PRs: ${prs.join('; ') || 'none'}` : null,
    f.reports.length ? `Its reports in the last 24 h (oldest first):\n${f.reports.map((r) => `- ${r.text}`).join('\n')}` : null,
    f.activity.length ? `Recent activity (oldest first):\n${f.activity.join('\n')}` : null,
    `Its last reply ends:\n${f.lastReply ?? '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ---- Words ----------------------------------------------------------------------------------

const prLabel = (p: StandupPr) => `PR #${p.number ?? p.url}`;
const live = (p: StandupPr) => p.state === 'open' || p.state === 'draft';

/** Each line once (case-insensitive), clipped, at most `n`. */
function lines(xs: (string | null | undefined)[], n: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    const l = x ? clip(oneLine(x), 140) : '';
    if (!l || seen.has(l.toLowerCase())) continue;
    seen.add(l.toLowerCase());
    out.push(l);
  }
  return out.slice(0, n);
}

/** The card built from the facts alone: what's shown when the model failed, or until it answers. */
export function factsOnly(w: WorkspaceFacts): StandupWords {
  const projects = w.agents.filter((f) => f.kind === 'project');
  const done = lines(
    [
      ...w.agents.flatMap((f) => f.prs.filter((p) => p.state === 'merged').map((p) => `Merged ${prLabel(p)}`)),
      ...w.requests
        .filter((r) => r.status === 'done' || r.status === 'review' || r.delivered)
        .map((r) => `${r.status === 'review' ? 'Ready for review' : 'Delivered'}: ${r.delivered ?? r.text}${r.prs.length ? ` (PR ${r.prs.map((n) => `#${n}`).join(', ')})` : ''}`),
      ...w.agents.flatMap((f) => f.doneTodos.map((t) => `Finished ${t.title}`)),
      ...w.agents.flatMap((f) => [...f.reports].reverse().filter((r) => /^\[(done|pr-opened)\]/.test(r.text)).map((r) => r.text.replace(/^\[[^\]]*\]\s*/, ''))),
    ],
    MAX_LINES.done,
  );
  const doing = lines(
    [
      ...projects.map(
        (f) => f.runningTodos[0] ?? (f.stillRunning ? `${f.name}: ${f.stillRunning}` : null) ?? (f.status === 'working' ? (f.activity.at(-1) ? `${f.name}: ${f.activity.at(-1)!.replace(/^\w+: /, '')}` : f.name) : null),
      ),
      ...w.requests.filter((r) => r.status === 'in-progress' || r.status === 'open').map((r) => r.text),
    ],
    MAX_LINES.doing,
  );
  const blocked = lines(
    w.agents.map((f) => {
      const failing = f.prs.find((p) => p.checks === 'failing' && live(p));
      return f.prompt ?? f.blockedTodos[0] ?? (failing ? `${prLabel(failing)} has failing checks` : null) ?? (f.needsYou ? `${f.name} is waiting on you` : null);
    }),
    MAX_LINES.blocked,
  );
  const next = lines(
    [
      ...w.agents.flatMap((f) => f.prs.filter((p) => live(p) && p.checks !== 'failing').map((p) => `Review and merge ${prLabel(p)}`)),
      ...w.agents.flatMap((f) => f.queuedTodos.slice(0, 2)),
    ],
    MAX_LINES.next,
  );
  return { done, doing, blocked, next };
}

/** A section of the model's reply: a list of strings (or one string), "none"-like lines dropped. */
function section(v: unknown, n: number): string[] {
  const xs = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  return lines(
    xs.filter((d): d is string => typeof d === 'string' && !!d.trim() && !/^(none|nothing|null|n\/a)\.?$/i.test(d.trim())),
    n,
  );
}

/** The model's reply, possibly in a code fence or with words around it. Null when it isn't usable. */
export function readWords(text: string): StandupWords | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (!j || typeof j !== 'object' || !('done' in j || 'doing' in j)) return null;
    return { done: section(j.done, MAX_LINES.done), doing: section(j.doing, MAX_LINES.doing), blocked: section(j.blocked, MAX_LINES.blocked), next: section(j.next, MAX_LINES.next) };
  } catch {
    return null;
  }
}

/** One tool-less Haiku turn per Workspace (`cheap-model.ts`). Null on any failure (the facts-only card takes over). */
export const summarizeWithHaiku: Summarizer = async (facts) => {
  let out = '';
  try {
    out = await askHaiku(
      `Write a short daily standup for this software project (one repo), about the project as a whole, for its owner. ` +
        `Several agents work in it; the facts below are theirs. Roll them up: don't write one line per agent or Session, and don't name a ` +
        `Session or branch unless it genuinely matters. Plain project terms, no filler, no first person. ` +
        `Use ONLY the facts below; never invent work, PRs or numbers. Answer ONLY with JSON: ` +
        `{"done": ["<merged PRs and delivered work in the last 24 h, newest first, at most ${MAX_LINES.done}>"], ` +
        `"doing": ["<what the project is in the middle of now, at most ${MAX_LINES.doing}>"], ` +
        `"blocked": ["<what needs the user or is in the way, at most ${MAX_LINES.blocked}>"], ` +
        `"next": ["<what comes next, at most ${MAX_LINES.next}>"]}.\n` +
        `Any list may be empty. Name a PR by its number. Keep every line under 100 characters.\n\n` +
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
  workspaceId: string;
  fingerprint: string;
  generatedAt: number;
  words: StandupWords;
  source: Standup['source'];
}

function readRow(workspaceId: string): Row | null {
  const r = db.prepare(`SELECT json FROM workspace_standups WHERE workspace_id = ?`).get(workspaceId) as { json: string } | undefined;
  return r ? (JSON.parse(r.json) as Row) : null;
}

const saveRow = (r: Row) =>
  db.prepare(`INSERT OR REPLACE INTO workspace_standups (workspace_id, fingerprint, generated_at, json) VALUES (?, ?, ?, ?)`).run(r.workspaceId, r.fingerprint, r.generatedAt, JSON.stringify(r));

const dropRow = (workspaceId: string) => db.prepare(`DELETE FROM workspace_standups WHERE workspace_id = ?`).run(workspaceId);

/** The card: the stored (or facts-only) words plus the live fields from the current facts. */
function card(w: WorkspaceFacts, words: StandupWords, source: Standup['source'], generatedAt: number): Standup {
  const prs = w.agents.flatMap((f) => f.prs).filter((p, i, all) => all.findIndex((q) => q.url === p.url) === i);
  return {
    id: w.workspaceId,
    workspaceId: w.workspaceId,
    needsYou: w.agents.some((f) => f.needsYou),
    agents: w.agents.length,
    done: words.done,
    doing: words.doing,
    blocked: words.blocked,
    next: words.next,
    prs,
    lastActiveAt: Math.max(0, ...w.agents.map((f) => f.lastActiveAt), ...w.requests.map((r) => r.at)),
    generatedAt,
    source,
  };
}

/** Whether a fact belongs to the Workspace: its own id, and (for a tab) a herdr ref of the same Workspace. */
const ownFact = (f: StandupFacts, workspaceId: string) =>
  f.workspaceId === workspaceId && (f.orchestratorId === null ? f.id === `agent:${workspaceId}` : (refWorkspace(f.orchestratorId) ?? workspaceId) === workspaceId);

export interface StandupDeps {
  summarize: Summarizer;
  /** A Workspace's regenerated card, after the response that started it went out (the SSE `standups` event). */
  emit?: (workspaceId: string, standup: Standup | null) => void;
  now?: () => number;
}

export interface StandupResult {
  /** Null when the Workspace has nothing to report (no live agents, no requests in the window). */
  standup: Standup | null;
  /** Model calls started by this call (tests). */
  modelCalls: number;
}

/** Order: waiting on you first, then the most recently active. */
export const byPriority = (a: Standup, b: Standup) => Number(b.needsYou) - Number(a.needsYou) || b.lastActiveAt - a.lastActiveAt;

export class Standups {
  private deps: StandupDeps;
  /** Regenerations in flight by Workspace id (one at a time per Workspace). */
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

  private regenerate(w: WorkspaceFacts, fp: string): Promise<void> {
    const running = this.inflight.get(w.workspaceId);
    if (running) return running;
    const p = this.slot(async () => {
      // The model only sees facts that were scoped and redacted already; `cardFor` redacts its words once more.
      const words = await this.deps.summarize(w).catch(() => null);
      saveRow({ workspaceId: w.workspaceId, fingerprint: fp, generatedAt: this.now(), words: words ?? factsOnly(w), source: words ? 'model' : 'facts' });
    }).finally(() => this.inflight.delete(w.workspaceId));
    this.inflight.set(w.workspaceId, p);
    return p;
  }

  /** The card as the cache has it now (facts-only when there is no row yet). */
  private cardFor(w: WorkspaceFacts, foreign: (s: string) => string): Standup {
    const row = readRow(w.workspaceId);
    const words = row ? row.words : factsOnly(w);
    const clean: StandupWords = { done: words.done.map(foreign), doing: words.doing.map(foreign), blocked: words.blocked.map(foreign), next: words.next.map(foreign) };
    // Secrets never leave in a card, whatever the cache or the model wrote (redact.ts).
    return redactDeep(row ? card(w, clean, row.source, row.generatedAt) : card(w, clean, 'facts', this.now()));
  }

  /**
   * One Workspace's standup. A fresh card comes from the cache; otherwise it is regenerated (awaited up to `budgetMs`,
   * then answered with what's there — the stale words or the facts-only card) and the finished card is emitted.
   * `repos` redacts other repos' PR links in the words, as a last line of defence for cached text.
   */
  async forWorkspace(all: WorkspaceFacts, opts: { budgetMs?: number; repos?: ReadonlySet<string> } = {}): Promise<StandupResult> {
    const workspaceId = all.workspaceId;
    const w: WorkspaceFacts = { ...all, agents: all.agents.filter((f) => ownFact(f, workspaceId)) };
    const foreign = (s: string) => (opts.repos ? redactForeignPrs(s, opts.repos) : s);
    // Nothing live and nothing done in the window: no card, and no stale row left behind.
    if (!w.agents.length && !w.requests.length) {
      dropRow(workspaceId);
      return { standup: null, modelCalls: 0 };
    }
    const now = this.now();
    const fp = fingerprint(w);
    const row = readRow(workspaceId);
    const fresh = row && row.fingerprint === fp && now - row.generatedAt < REFRESH_MS;
    const tooSoon = row && now - row.generatedAt < MIN_GAP_MS;
    if (fresh || tooSoon) return { standup: this.cardFor(w, foreign), modelCalls: 0 };
    const pending = this.regenerate(w, fp);
    // Every client (the Mac and the phone) gets the new words once they're written, not only the one that asked.
    void pending.then(() => this.deps.emit?.(workspaceId, this.cardFor(w, foreign)));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([pending, new Promise<void>((r) => (timer = setTimeout(r, opts.budgetMs ?? (row ? STALE_BUDGET_MS : 8000))))]);
    clearTimeout(timer);
    return { standup: this.cardFor(w, foreign), modelCalls: 1 };
  }
}
