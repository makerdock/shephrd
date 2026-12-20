import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AgentStatus, IdleTriage, IdleTriageOutcome, Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { db, parseJson } from '../store/db.ts';
import { redact } from '../redact.ts';
import type { DecideFetch } from './route-decision.ts';

/**
 * Idle triage: event-driven supervision with decision-model judgment (HF-4). When a Session goes quiet, ONE decision
 * call reads its last response and decides what the silence means — seconds after the turn ends, replacing the hours
 * of detection latency the 2-hourly health check classification had.
 *
 * Event intake, two sources that funnel into one debounce per pane:
 *
 * - **herdr pane status changes**, consumed as the fleet's `agent-status` events. The herdr client already streams
 *   `events.subscribe` (herdr/client.ts) and `Fleet.diff` turns pane status flips into `agent-status` events, so
 *   there is nothing new to subscribe and no snapshot polling to add: a Lead going `idle`/`blocked` is the trigger,
 *   a Lead going `working` cancels it. This covers cloud Sessions too — the bridge (cloud/bridge.ts) reports the
 *   box's hook-derived agent state to herdr (`pane.report_agent`), so a cloud Stop surfaces here as well.
 * - **cloud hook events** (`Stop` / `Notification`), observed where they land: `POST /api/hooks/claude`
 *   (`observeHook`, wired in routes.ts). Hooks arrive seconds before herdr's state catches up and carry the event
 *   kind, so they start the same debounce earlier; the debounce makes the double intake one triage.
 *
 * Debounce: `DEBOUNCE_MS` (30 s) per Session. A pane that goes `working` again inside the window never triggers
 * triage. One triage per quiet episode: an intervening `working` ends the episode, otherwise re-triggers are skipped.
 *
 * The decision (`decideSilence`): one decision-model call — the same Vercel AI Gateway `/v1/decisions` pattern as the
 * intake router (route-decision.ts), `SHEPHRD_DECISION_MODEL` (default `subquadratic/subq-snap-1.3` here), a
 * `TRIAGE_TIMEOUT_MS` cap, never throwing. One choice question, three outcomes:
 *
 * - `needs_you` — the last response waits on the user (a question, a permission, input needed): a Needs-you card is
 *   filed through the same machinery as `ask_decision` (chat-ask.ts `recordDecision`).
 * - `report_up` — done with a deliverable, stuck, errored: the Workspace agent hears it through the existing report
 *   flow (reports.ts `note`, batched `[report]`).
 * - `digest` — a minor note, nothing actionable: recorded in the ledger memory and the decisions table only.
 *
 * Approved policy, two deterministic rules around the model:
 *
 * - **done-but-unmerged**: a quiet Session with an open PR ALWAYS files a needs-you card (merging needs the user's
 *   approval), before and independent of the model — `source` `rule`, no model call spent.
 * - **silence is never the safe default**: low confidence (`< MIN_CONFIDENCE`), a gateway error, a timeout or an
 *   unusable answer all become `report_up` with `source` `fallback`.
 *
 * Every decision is recorded in `triage_decisions` (outcome, model, confidence, latency) — the calibration dataset,
 * read at `GET /workspaces/:id/triage-decisions`.
 *
 * The backstop (`reconcileCoverage`): the demoted health check's only job — verify the event stream isn't missing
 * panes. It reports live Sessions with no projection row, rows the projection still reads `working` after
 * `BACKSTOP_SILENT_MS` of silence, and quiet rows nobody triaged. It never classifies and never nudges; the old
 * classify-and-nudge behavior stays available behind `SHEPHRD_HEALTH_LEGACY=1` (routes.ts) for rollback.
 */

/** Quiet-episode debounce per Session; a pane working again inside this window never triggers triage. */
export const DEBOUNCE_MS = 30_000;
/** The longest a triage decision call may take; a slow call falls back to `report_up`. */
export const TRIAGE_TIMEOUT_MS = Number(process.env.SHEPHRD_TRIAGE_TIMEOUT_MS) || 5000;
/** Below this confidence the outcome is `report_up` (source `fallback`). */
export const MIN_CONFIDENCE = 0.55;
/** A row the projection reads `working` with nothing heard for this long is a backstop gap. */
export const BACKSTOP_SILENT_MS = 2 * 3600_000;
/** A quiet (idle/blocked) row this old without a triage decision is a missed event. */
export const UNTRIAGED_MS = 10 * 60_000;

/** The decision model idle triage calls; override with `SHEPHRD_DECISION_MODEL` (the intake router's env plumbing). */
export const triageModel = (env: NodeJS.ProcessEnv = process.env): string => env.SHEPHRD_DECISION_MODEL ?? 'subquadratic/subq-snap-1.3';

/** `SHEPHRD_IDLE_TRIAGE=0` turns triage off entirely (events are still observed, nothing is decided or filed). */
export function triageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SHEPHRD_IDLE_TRIAGE !== '0';
}

db.exec(`
  CREATE TABLE IF NOT EXISTS triage_decisions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS triage_decisions_ws ON triage_decisions (workspace_id, at);
  CREATE INDEX IF NOT EXISTS triage_decisions_session ON triage_decisions (session_id, at);
`);

/** Record one decision (the calibration dataset). Every stored string passes the db handle's redaction. */
export function recordTriage(t: Omit<IdleTriage, 'id'> & { id?: string }): IdleTriage {
  const row: IdleTriage = { ...t, id: t.id ?? `tr-${randomBytes(6).toString('hex')}` };
  db.prepare(`INSERT OR REPLACE INTO triage_decisions (id, session_id, workspace_id, at, json) VALUES (?, ?, ?, ?, ?)`).run(row.id, row.sessionId, row.workspaceId, row.at, JSON.stringify(row));
  return row;
}

/** The Workspace's recorded decisions, newest first. */
export function listTriageDecisions(workspaceId: string, limit = 100): IdleTriage[] {
  const rows = db.prepare(`SELECT json FROM triage_decisions WHERE workspace_id = ? ORDER BY at DESC LIMIT ?`).all(workspaceId, limit) as { json: string }[];
  return rows.map((r) => parseJson<IdleTriage>(r.json));
}

/** The newest decision for a Session, when one exists (the backstop's missed-event check). */
export function latestTriageFor(sessionId: string): IdleTriage | null {
  const row = db.prepare(`SELECT json FROM triage_decisions WHERE session_id = ? ORDER BY at DESC LIMIT 1`).get(sessionId) as { json: string } | undefined;
  return row ? parseJson<IdleTriage>(row.json) : null;
}

// ---- The decision call -----------------------------------------------------------------------------------------

const OUTCOME_DESCRIPTIONS: Record<IdleTriageOutcome, string> = {
  needs_you: 'The last response is waiting on the user: it asks a question, needs a permission or approval, or cannot continue without input only the user can give',
  report_up: 'The work is done with a deliverable to show, OR the agent is stuck, looping or errored: the orchestrating Workspace agent should hear about this and act',
  digest: 'Nothing actionable: a routine progress note, a turn that ended mid-plan with more work obviously still queued, or minor noise worth only recording',
};

/** The one question, in the OpenAI-compatible decisions shape. */
export function silenceQuestion(): Record<string, unknown>[] {
  return [
    {
      type: 'choice',
      name: 'silence',
      instructions:
        'You supervise a fleet of coding agents. This session just went quiet (its turn ended or it blocked). Given its last response and context, decide what the silence means. Choose digest only when clearly nothing needs anyone; when in doubt choose report_up.',
      choices: Object.entries(OUTCOME_DESCRIPTIONS).map(([value, description]) => ({ value, description })),
    },
  ];
}

export interface SilenceInput {
  name: string;
  status: string;
  kind: string | null;
  outcome: string;
  branch: string | null;
  openTodos: number;
  /** The session's last response (its closing reply), when one was read. */
  lastResponse: string | null;
  openPrs: string[];
}

/** The state the question is asked against. */
export function silenceState(input: SilenceInput): string {
  return [
    `[session] "${input.name}" — status ${input.status}, ${input.kind ?? 'unclassified'} work, outcome ${input.outcome}${input.branch ? `, branch ${input.branch}` : ''}`,
    `Open todos: ${input.openTodos}. Open PRs: ${input.openPrs.join(', ') || 'none'}.`,
    '',
    '[its last response]',
    input.lastResponse?.trim() ? input.lastResponse : '(nothing was read: the transcript ended without a reply, or the pane is gone)',
  ].join('\n');
}

const answerSchema = z.object({
  type: z.string(),
  name: z.string().nullish(),
  choice: z.string().optional(),
  confidence: z.number().optional(),
});
const answersSchema = z.array(answerSchema);

export interface SilenceDecision {
  outcome: IdleTriageOutcome;
  confidence: number;
}

/** Parse the gateway's answers into the outcome, or null when the answer is missing or out of shape. */
export function parseSilence(answers: unknown): SilenceDecision | null {
  const parsed = answersSchema.safeParse(answers);
  if (!parsed.success) return null;
  const a = parsed.data.find((x) => x.name === 'silence');
  if (!a || a.type !== 'choice' || typeof a.choice !== 'string') return null;
  if (!(a.choice in OUTCOME_DESCRIPTIONS)) return null;
  return { outcome: a.choice as IdleTriageOutcome, confidence: typeof a.confidence === 'number' ? a.confidence : 0 };
}

const realFetch: DecideFetch = async (url, init) => {
  const res = await fetch(url, { method: 'POST', headers: init.headers, body: init.body });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

/**
 * One decision call on a session's silence. Resolves to null — never throws — when there is no key, the call fails or
 * times out, or the answer can't be parsed: the caller then applies the fallback policy (`report_up`).
 */
export async function decideSilence(
  input: SilenceInput,
  fetchImpl: DecideFetch = realFetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<(SilenceDecision & { model: string; latencyMs: number }) | null> {
  if (!env.AI_GATEWAY_API_KEY) return null;
  const start = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TRIAGE_TIMEOUT_MS);
  try {
    const body = JSON.stringify({ model: triageModel(env), input: silenceState(input), questions: silenceQuestion() });
    // `fetch` has no per-call timeout of its own here: race it against the abort clock.
    const result = await Promise.race([
      fetchImpl('https://ai-gateway.vercel.sh/v1/decisions', {
        headers: { Authorization: `Bearer ${env.AI_GATEWAY_API_KEY}`, 'Content-Type': 'application/json' },
        body,
      }),
      new Promise<null>((resolve) => {
        ac.signal.addEventListener('abort', () => resolve(null), { once: true });
      }),
    ]);
    if (!result || result.status >= 400) return null;
    const parsed = parseSilence((result.json as { answers?: unknown })?.answers);
    if (!parsed) return null;
    return { ...parsed, model: triageModel(env), latencyMs: Date.now() - start };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- Wiring ----------------------------------------------------------------------------------------------------

/** What the wiring needs: everything live is injected, so the module is unit-tested without herdr or the gateway. */
export interface IdleTriageDeps {
  /** `Fleet.lastMessage`: the pane's closing reply, when one can be read. */
  lastMessage: (paneId: string) => Promise<string | null>;
  /** The Session's open (or draft) PRs, e.g. from `Attention.shipFacts`. Never throws — resolve [] on failure. */
  openPrs: (o: Orchestrator) => Promise<{ url: string; number: number | null; state: string }[]>;
  /** File a Needs-you card (chat-ask.ts `recordDecision`): the question, its context, the Session's own pane as asker. */
  fileCard: (o: Orchestrator, question: string, context: string) => Promise<void> | void;
  /** Deliver a fact to the Workspace agent through the report flow (reports.ts `note`). */
  reportUp: (o: Orchestrator, fact: string) => void;
  /** Record a digest-only note (ledger `remember`). */
  digestNote: (o: Orchestrator, text: string) => void;
  /** The session's outcome and open-todo count for the decision state. */
  contextOf?: (o: Orchestrator) => { outcome: string; openTodos: number };
  now?: () => number;
  debounceMs?: number;
  fetchImpl?: DecideFetch;
  env?: NodeJS.ProcessEnv;
}

/** The end of a reply (where its question is), without markdown noise. */
function tail(text: string, n = 420): string {
  const t = text.replace(/```[\s\S]*?```/g, '').replace(/[#*_`>]/g, '').replace(/\n{2,}/g, '\n').trim();
  return t.length > n ? `…${t.slice(-(n - 1))}` : t;
}

const label = (o: Orchestrator) => (o.session ? `Session "${o.name}"` : `"${o.name}"`);

export interface IdleTriageWiring {
  /** Hook events land here (`POST /api/hooks/claude`): a Stop or Notification starts the same debounce, earlier than herdr. */
  observeHook: (paneId: string, event: string) => void;
  /** The newest decision per Session, for the backstop and tests. */
  pendingCount: () => number;
  /** Cancel every pending debounce (shutdown). */
  dispose: () => void;
  /** Run the triage for one Orchestrator now, skipping the debounce (tests, the backstop). */
  triageNow: (o: Orchestrator) => Promise<IdleTriage | null>;
}

/**
 * Wire idle triage into the fleet's events. Local AND cloud panes both arrive as `agent-status` (the bridge mirrors
 * cloud hook states into herdr); hooks observed at the ingestion route start the same debounce earlier. Returns the
 * hook observer routes.ts calls from `POST /api/hooks/claude`.
 */
export function wireIdleTriage(fleet: Fleet, deps: IdleTriageDeps): IdleTriageWiring {
  const now = deps.now ?? (() => Date.now());
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
  const env = deps.env ?? process.env;
  const pending = new Map<string, NodeJS.Timeout>();
  /** Sessions already triaged for their current quiet episode; a `working` transition clears the entry. */
  const triaged = new Set<string>();

  const orchestratorOf = (paneId: string): Orchestrator | undefined =>
    fleet.orchestrators().find((o) => o.level === 'project' && o.leadPaneId === paneId);

  const cancel = (id: string) => {
    const t = pending.get(id);
    if (t) clearTimeout(t);
    pending.delete(id);
  };

  const schedule = (o: Orchestrator) => {
    if (!triageEnabled(env)) return;
    if (triaged.has(o.id)) return;
    cancel(o.id);
    const timer = setTimeout(() => {
      pending.delete(o.id);
      void triageNow(o).catch((err) => console.error('[idle-triage] triage failed:', (err as Error).message));
    }, debounceMs);
    timer.unref?.();
    pending.set(o.id, timer);
  };

  /** One quiet episode's triage: deterministic rules first, then the one decision call, then the outcome action. */
  const triageNow = async (o: Orchestrator): Promise<IdleTriage | null> => {
    if (!triageEnabled(env)) return null;
    // Re-read the live Orchestrator at fire time: closed inside the debounce window (or gone from the snapshot) is
    // nothing to triage, and a status that moved back to working cancels like the event would have.
    const live = fleet.orchestrators().find((x) => x.id === o.id);
    if (!live) return null;
    o = live;
    if (o.status === 'working') return null;
    triaged.add(o.id);
    const at = now();
    const reply = redact((await deps.lastMessage(o.leadPaneId).catch(() => null)) ?? '');
    const prs = await deps.openPrs(o).catch(() => [] as { url: string; number: number | null; state: string }[]);
    const open = prs.filter((p) => p.state === 'open' || p.state === 'draft');
    const question = reply ? tail(reply, 300) : null;

    // Deterministic, before and independent of the model: done-but-unmerged ALWAYS files a needs-you card.
    if (open.length) {
      const pr = open[0]!;
      const ref = `#${pr.number ?? pr.url}`;
      const q = `Merge ${ref} of ${label(o)}? Its work is in and the PR is still open — merging needs your call.`;
      await deps.fileCard(o, q, `Session "${o.name}" went quiet with ${pr.url} unmerged.${question ? ` Its last message ended: ${question}` : ''}`);
      return recordTriage({
        sessionId: o.id,
        workspaceId: o.workspaceId,
        outcome: 'needs_you',
        confidence: 0,
        model: null,
        latencyMs: 0,
        source: 'rule',
        reason: `done but ${ref} is unmerged`,
        at,
      });
    }

    const ctx = deps.contextOf?.(o) ?? { outcome: o.session?.outcome ?? 'pr', openTodos: 0 };
    const decision = await decideSilence(
      {
        name: o.name,
        status: o.status,
        kind: o.session?.kind ?? null,
        outcome: ctx.outcome,
        branch: o.session?.branch ?? null,
        openTodos: ctx.openTodos,
        lastResponse: reply || null,
        openPrs: [],
      },
      deps.fetchImpl ?? realFetch,
      env,
    );

    // The approved policy: unsure, errored or timed out → report_up. Silence is never the safe default.
    const confident = decision && decision.confidence >= MIN_CONFIDENCE;
    const outcome: IdleTriageOutcome = confident ? decision.outcome : 'report_up';
    const source: IdleTriage['source'] = confident ? 'decision-model' : 'fallback';
    const why = decision ? `confidence ${decision.confidence.toFixed(2)}` : 'the decision call failed or timed out';

    const base = { sessionId: o.id, workspaceId: o.workspaceId, at };
    if (outcome === 'needs_you') {
      const q = question ?? `${label(o)} is quiet and seems to wait on you.`;
      await deps.fileCard(o, q.length <= 500 ? q : q.slice(0, 500), `Session "${o.name}" went quiet.${question ? ` Its last message ended: ${question}` : ''}`);
      return recordTriage({ ...base, outcome, confidence: decision?.confidence ?? 0, model: decision?.model ?? null, latencyMs: decision?.latencyMs ?? 0, source, reason: `waiting on the user: ${(question ?? 'no reply read').slice(0, 120)}` });
    }
    if (outcome === 'digest') {
      deps.digestNote(o, `${label(o)} [${o.id}] ended a turn, nothing actionable.${reply ? ` It said: ${tail(reply, 300)}` : ''}`);
      return recordTriage({ ...base, outcome, confidence: decision?.confidence ?? 0, model: decision?.model ?? null, latencyMs: decision?.latencyMs ?? 0, source, reason: 'nothing actionable' });
    }
    const fact = `${label(o)} [${o.id}] went quiet — triaged as needing attention (${source === 'fallback' ? `the triage model was unsure or unreachable: ${why}` : 'the triage model read it as done, stuck or errored'}).${reply ? ` It said: ${tail(reply, 500)}` : ' No closing reply could be read.'} Read it with read_session and act: nudge it, finish it, or bring the user what needs them.`;
    deps.reportUp(o, fact);
    return recordTriage({ ...base, outcome, confidence: decision?.confidence ?? 0, model: decision?.model ?? null, latencyMs: decision?.latencyMs ?? 0, source, reason: source === 'fallback' ? `fallback: ${why}` : 'done, stuck or errored' });
  };

  fleet.on('agent-status', (e: { orchestrator: Orchestrator; agent: { paneId: string }; from: AgentStatus; to: AgentStatus }) => {
    const o = e.orchestrator;
    if (o.level !== 'project' || e.agent.paneId !== o.leadPaneId) return;
    if (e.to === 'working') {
      cancel(o.id);
      triaged.delete(o.id);
      return;
    }
    if (e.to === 'idle' || e.to === 'blocked' || e.to === 'done') schedule(o);
  });

  return {
    observeHook: (paneId, event) => {
      if (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'PostToolUse') {
        const o = orchestratorOf(paneId);
        if (o) {
          cancel(o.id);
          triaged.delete(o.id);
        }
        return;
      }
      if (event !== 'Stop' && event !== 'Notification') return;
      const o = orchestratorOf(paneId);
      if (o) schedule(o);
    },
    pendingCount: () => pending.size,
    dispose: () => {
      for (const id of [...pending.keys()]) cancel(id);
    },
    triageNow,
  };
}

// ---- The backstop ----------------------------------------------------------------------------------------------

export interface BackstopGap {
  id: string;
  name: string;
  problem: string;
}

export interface Coverage {
  gaps: BackstopGap[];
  summary: string;
}

interface BackstopRow {
  id: string;
  name: string;
  status: AgentStatus;
  lastEventAt: number;
  closedAt: number | null;
}

/**
 * The demoted health check: a reconciliation pass, not a classification. Verify the event stream isn't missing panes —
 * nothing more. Pure apart from the two injected lists. A gap is:
 *
 * - a live project Orchestrator with no projection row (the projection missed its spawn);
 * - a row still reading `working` after `BACKSTOP_SILENT_MS` of silence (its events are not arriving);
 * - a quiet (idle/blocked) row older than `UNTRIAGED_MS` that no triage decision covers (the triage stream missed it).
 */
export function reconcileCoverage(
  workspaceId: string,
  live: Pick<Orchestrator, 'id' | 'name' | 'status'>[],
  rows: BackstopRow[],
  now: number,
  latestTriage: (sessionId: string) => IdleTriage | null = latestTriageFor,
): Coverage {
  const gaps: BackstopGap[] = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const o of live) {
    const row = byId.get(o.id);
    if (!row || row.closedAt !== null) {
      gaps.push({ id: o.id, name: o.name, problem: 'the state projection has no live row for it — its events are not being projected' });
      continue;
    }
    if (row.status === 'working' && now - row.lastEventAt > BACKSTOP_SILENT_MS) {
      gaps.push({ id: o.id, name: o.name, problem: `the projection reads it working but nothing was heard for ${Math.round((now - row.lastEventAt) / 3600_000)}h — the event stream may be missing it` });
      continue;
    }
    if ((row.status === 'idle' || row.status === 'blocked') && now - row.lastEventAt > UNTRIAGED_MS) {
      const t = latestTriage(o.id);
      if (!t || t.at < row.lastEventAt) {
        gaps.push({ id: o.id, name: o.name, problem: `it has been ${row.status} for ${Math.round((now - row.lastEventAt) / 60_000)}min with no triage decision — idle triage missed it` });
      }
    }
  }
  const summary = gaps.length ? `${gaps.length} session${gaps.length === 1 ? '' : 's'} the event stream may be missing` : 'coverage ok';
  return { gaps, summary };
}

/** The gaps as the Workspace agent reads them, or null when coverage is complete (the reminder stays silent). */
export function backstopMessage(c: Coverage): string | null {
  if (!c.gaps.length) return null;
  return [
    `Event-stream reconciliation (the health check no longer classifies — idle triage decides live; this verifies nothing is missed). Look into these, read_session or the pane as fits:`,
    ...c.gaps.map((g) => `- "${g.name}" [${g.id}]: ${g.problem}`),
  ].join('\n');
}
