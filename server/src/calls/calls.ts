import { randomBytes } from 'node:crypto';
import type { CallAction, CallEndRequest, CallEndResult, CallErrorCode, CallResumeRequest, CallSession, CallToolRequest, CallToolResult, CallTranscriptLine } from '@shephrd/shared';
import { addLiteralSecret, redact } from '../redact.ts';
import type { WorkspaceFacts } from '../workspace-agent/standups.ts';
import { callInstructions, callRail } from './context.ts';
import { ProviderError, scrubKey, type VoiceProvider } from './provider.ts';
import { callCostUsd, dailyCapUsd, dayKey, usd } from './spend.ts';
import { CALL_TOOLS, parseArgs, runTool, type ToolDeps } from './tools.ts';

/**
 * Calls: a live voice call with a Workspace's agent, started from its standup card (docs/API.md "Calls").
 *
 * - `start`: the Workspace's call context (its standup facts, Needs-you cards and Sessions, `context.ts`), the tool
 *   schemas (`tools.ts`), and a short-lived client secret minted by the provider (`openai.ts`) with all of it baked
 *   in. The secret goes back to the device once, in that response, and is never stored here; the API key never
 *   leaves this process (registered with `redact.ts` too, so no log, body or event can carry it).
 * - `tool`: runs one realtime function call on the server and records it (count, and the rail's actions).
 * - `resume`: the device's socket dropped (a network change): a fresh client secret for a new realtime session of the
 *   same call (same id, start, cap and topic), its instructions seeded with the transcript so far and the actions
 *   already taken (`context.ts` "The call so far"), and the same tools. Not a new call for the spend cap (no `budget`
 *   check), but its minutes keep counting: the call's cost runs from its first start to its end.
 * - `end`: posts a short summary (what the user said, what was done) into the Workspace agent chat, so the text agent
 *   knows what was decided, and logs one usage line (duration, tool calls; no secret). Idempotent.
 * - Spend: each call's estimated cost (`spend.ts`, length × a per-minute rate) counts toward today's total; past
 *   `SHEPHRD_CALL_DAILY_CAP_USD` (default $5) `start` refuses with 429 `budget`. Open calls count as they run. The
 *   total is in memory, so a restart resets it. The end summary and the usage line carry the call's cost.
 * - A call may carry an opening `topic` (a Needs-you card's title, from the notification action): the instructions
 *   tell the model to start there.
 * - Calls live in memory only. Each is capped at `MAX_CALL_SEC` (30 min): after the cap (plus a short grace) its tools
 *   answer `expired`, and a call nobody ended is dropped `KEEP_MS` after its cap, logging its usage line then.
 */

export const MAX_CALL_SEC = 30 * 60;
/** Tools still run this long after the cap (a last answer as the device hangs up). */
const GRACE_MS = 60_000;
/** A call's record (for `GET` and a late `end`) is kept this long after its cap. */
const KEEP_MS = 30 * 60_000;
const MAX_LINES = 400;
const MAX_LINE = 2000;

export class CallFailure extends Error {
  status: number;
  code: CallErrorCode;
  constructor(status: number, code: CallErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface CallDeps extends ToolDeps {
  workspace: (id: string) => { id: string; name: string } | null;
  /** The provider's API key (`OPENAI_API_KEY`), read per call. Null: no key. */
  apiKey: () => string | null;
  provider: VoiceProvider;
  now?: () => number;
  /** Today's spend cap in USD, read per start. Default `SHEPHRD_CALL_DAILY_CAP_USD`, else $5 (`spend.ts`). */
  dailyCapUsd?: () => number;
  /** One line per call start and end. Default `console.log`. */
  log?: (line: string) => void;
}

interface CallRecord {
  /** The session as served by `GET` (no client secret). */
  session: Omit<CallSession, 'clientSecret'>;
  tools: number;
  actions: CallAction[];
  endedAt: number | null;
  /** The opening topic (`cleanTopic`), kept so a resumed session still knows why the user called. */
  topic: string | null;
}

const newId = () => `call_${randomBytes(4).toString('hex')}`;

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The transcript as sent, checked and redacted: known speakers, text only, bounded. */
export function cleanTranscript(raw: unknown): CallTranscriptLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l): l is CallTranscriptLine => !!l && typeof l === 'object' && (l.who === 'user' || l.who === 'agent') && typeof l.text === 'string' && !!l.text.trim())
    .slice(-MAX_LINES)
    .map((l) => ({ who: l.who, text: redact(clip(l.text.trim(), MAX_LINE)), at: typeof l.at === 'number' ? l.at : 0 }));
}

/** An opening topic as sent: one line, bounded, redacted. Null when absent or blank. */
export function cleanTopic(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = oneLine(raw);
  return t ? redact(clip(t, 300)) : null;
}

const REASONS: Record<NonNullable<CallEndRequest['reason']>, string> = { user: 'ended by the user', timeout: 'hit the 30-minute cap', error: 'dropped' };

/**
 * The summary posted into the Workspace agent chat when a call ends: built from the transcript and the actions (no
 * model call). Null when nothing was said or done.
 */
export function callSummary(input: { durationMs: number; reason: CallEndRequest['reason']; transcript: CallTranscriptLine[]; actions: CallAction[]; costUsd?: number }): string | null {
  const user = input.transcript.filter((l) => l.who === 'user');
  if (!user.length && !input.actions.length) return null;
  const lastAgent = [...input.transcript].reverse().find((l) => l.who === 'agent');
  const lines = [
    `Summary of my voice call with you just now (${duration(input.durationMs)}, ${REASONS[input.reason ?? 'user']}).${input.costUsd === undefined ? '' : ` Estimated cost: ${usd(input.costUsd)}.`} Nothing to do unless something below needs follow-up.`,
  ];
  if (input.actions.length) {
    lines.push('', 'Done on the call:');
    for (const a of input.actions) lines.push(`- ${a.status === 'done' ? '✓' : '✗ failed:'} ${a.label}`);
  }
  if (user.length) {
    lines.push('', 'What the user said:');
    // The most recent part of the call matters most; older lines are dropped first.
    for (const l of user.slice(-10)) lines.push(`- "${clip(oneLine(l.text), 240)}"`);
  }
  if (lastAgent) lines.push('', `Last thing said on the call: "${clip(oneLine(lastAgent.text), 300)}"`);
  return redact(lines.join('\n'));
}

export class Calls {
  private deps: CallDeps;
  private calls = new Map<string, CallRecord>();
  /** Finished calls' estimated cost, for the local day they ended on (only today's is kept). */
  private spent = { day: '', usd: 0 };

  constructor(deps: CallDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private log(line: string) {
    (this.deps.log ?? console.log)(redact(line));
  }

  private capAt(c: CallRecord) {
    return c.session.startedAt + c.session.maxDurationSec * 1000;
  }

  /** The call's billed length: from its start to its end, at most its cap. */
  private billedMs(c: CallRecord, endedAt: number) {
    return Math.min(endedAt, this.capAt(c)) - c.session.startedAt;
  }

  /** Adds a finished call's cost to the day it ended on. */
  private charge(usdAmount: number, at: number) {
    const day = dayKey(at);
    if (this.spent.day !== day) this.spent = { day, usd: 0 };
    this.spent.usd += usdAmount;
  }

  /** Today's estimated spend: finished calls plus every open call so far. */
  spentToday(): number {
    const now = this.now();
    let total = this.spent.day === dayKey(now) ? this.spent.usd : 0;
    for (const c of this.calls.values()) if (c.endedAt === null) total += callCostUsd(this.billedMs(c, now));
    return total;
  }

  private usage(c: CallRecord, reason: string, endedAt: number) {
    const cost = callCostUsd(this.billedMs(c, endedAt));
    this.charge(cost, endedAt);
    this.log(`[calls] ${c.session.id} ended (${reason}) after ${duration(endedAt - c.session.startedAt)} · ${c.tools} tool call${c.tools === 1 ? '' : 's'} · ${c.actions.length} action${c.actions.length === 1 ? '' : 's'} · workspace ${c.session.workspaceId} · ${c.session.model} · ~${usd(cost)}`);
  }

  /** Calls still open (not ended, inside their cap and grace): the idle gate's signal. */
  openCount(): number {
    const now = this.now();
    let n = 0;
    for (const c of this.calls.values()) if (c.endedAt === null && now <= this.capAt(c) + GRACE_MS) n++;
    return n;
  }

  /** Drop calls kept past `KEEP_MS` after their cap; one nobody ended logs its usage line now. */
  prune() {
    const now = this.now();
    for (const [id, c] of this.calls) {
      if (now < this.capAt(c) + KEEP_MS) continue;
      if (c.endedAt === null) this.usage(c, 'abandoned', Math.min(now, this.capAt(c)));
      this.calls.delete(id);
    }
  }

  private record(id: string): CallRecord {
    this.prune();
    const c = this.calls.get(id);
    if (!c) throw new CallFailure(404, 'not-found', 'No such call.');
    return c;
  }

  /**
   * `POST /calls`: mint a call for the Workspace, opening on `topic` when given. Throws `CallFailure` (404 not-found,
   * 429 budget, 503 no-key, 502 provider-error).
   */
  async start(workspaceId: unknown, topic?: unknown): Promise<CallSession> {
    this.prune();
    const ws = typeof workspaceId === 'string' ? this.deps.workspace(workspaceId) : null;
    if (!ws) throw new CallFailure(404, 'not-found', 'No such Workspace.');
    const cap = this.deps.dailyCapUsd?.() ?? dailyCapUsd();
    const spent = this.spentToday();
    if (spent >= cap) {
      this.log(`[calls] refused for workspace ${ws.id}: today's spend ~${usd(spent)} reached the ${usd(cap)} cap`);
      throw new CallFailure(429, 'budget', `Today's call budget is used up (about ${usd(spent)} of ${usd(cap)}). It resets at midnight; raise SHEPHRD_CALL_DAILY_CAP_USD in ~/.shephrd/.env to allow more.`);
    }
    const now = this.now();
    const opening = cleanTopic(topic);
    const minted = await this.mint(ws, now, { topic: opening });
    const session: Omit<CallSession, 'clientSecret'> = {
      id: newId(),
      workspaceId: ws.id,
      workspaceName: ws.name,
      provider: this.deps.provider.id,
      model: this.deps.provider.model,
      voice: this.deps.provider.voice,
      expiresAt: minted.expiresAt,
      url: this.deps.provider.url,
      startedAt: now,
      maxDurationSec: MAX_CALL_SEC,
      rail: minted.rail,
    };
    this.calls.set(session.id, { session, tools: 0, actions: [], endedAt: null, topic: opening });
    this.log(`[calls] ${session.id} started for workspace ${ws.id} (${session.model}, ${session.voice})${opening ? ' with a topic' : ''}`);
    return { ...session, clientSecret: minted.clientSecret };
  }

  /**
   * `POST /calls/:id/resume`: the same call on a fresh client secret, after the device's socket dropped. Throws
   * `CallFailure` (404 not-found, 410 expired when ended or past its cap, 503 no-key, 502 provider-error). No
   * `budget` refusal: it isn't a new call, and its minutes already count toward today's spend.
   */
  async resume(id: string, body: Partial<CallResumeRequest> | null | undefined): Promise<CallSession> {
    const c = this.record(id);
    const now = this.now();
    if (c.endedAt !== null || now >= this.capAt(c)) throw new CallFailure(410, 'expired', 'This call has ended.');
    const ws = this.deps.workspace(c.session.workspaceId);
    if (!ws) throw new CallFailure(404, 'not-found', 'No such Workspace.');
    const minted = await this.mint(ws, now, { topic: c.topic, transcript: cleanTranscript(body?.transcript), actions: c.actions });
    // A late end (the device gave up while this mint ran) wins: don't hand out a secret for an ended call.
    if (c.endedAt !== null) throw new CallFailure(410, 'expired', 'This call has ended.');
    c.session = { ...c.session, workspaceName: ws.name, expiresAt: minted.expiresAt, rail: minted.rail };
    this.log(`[calls] ${c.session.id} resumed after a dropped connection (${duration(now - c.session.startedAt)} in)`);
    return { ...c.session, clientSecret: minted.clientSecret };
  }

  /**
   * The Workspace's call context (its standup facts, Needs-you cards and Sessions), and a client secret minted with
   * it baked in. `extra` carries the opening topic, and for a resumed call the transcript and actions so far. Throws
   * `CallFailure` (503 no-key, 502 provider-error).
   */
  private async mint(ws: { id: string; name: string }, now: number, extra: { topic: string | null; transcript?: CallTranscriptLine[]; actions?: CallAction[] }) {
    const key = this.deps.apiKey();
    if (!key) throw new CallFailure(503, 'no-key', 'Calls need an OpenAI API key: add OPENAI_API_KEY to ~/.shephrd/.env.');
    // From here on, the key is scrubbed from everything `redact` sees (logs, bodies, events).
    addLiteralSecret(key);
    const empty: WorkspaceFacts = { workspaceId: ws.id, agents: [], requests: [] };
    // A call still starts when a fact source fails: the model can call project_state later.
    const facts = await this.deps.facts(ws.id).catch(() => empty);
    const cards = (() => {
      try {
        return this.deps.attention(ws.id);
      } catch {
        return [];
      }
    })();
    const sessions = this.deps.sessions(ws.id);
    const instructions = callInstructions({
      workspaceName: ws.name, facts, cards, sessions, now,
      ...(extra.topic ? { topic: extra.topic } : {}),
      ...(extra.transcript ? { transcript: extra.transcript, actions: extra.actions ?? [] } : {}),
    });
    let minted;
    try {
      minted = await this.deps.provider.mint({ apiKey: key, instructions, tools: CALL_TOOLS });
    } catch (err) {
      const msg = redact(scrubKey(err instanceof ProviderError ? err.message : `Couldn't start the call: ${(err as Error).message ?? String(err)}`, key));
      this.log(`[calls] mint failed for workspace ${ws.id}: ${msg}`);
      throw new CallFailure(502, 'provider-error', msg);
    }
    return { ...minted, rail: callRail(facts, cards) };
  }

  /** `GET /calls/:id`: the call without its client secret (it is never stored). */
  get(id: string): Omit<CallSession, 'clientSecret'> {
    return { ...this.record(id).session };
  }

  /** `POST /calls/:id/tool`. Throws `CallFailure` only for an unknown (404) or ended/expired (410) call. */
  async tool(id: string, body: Partial<CallToolRequest> | null | undefined): Promise<CallToolResult> {
    const c = this.record(id);
    const now = this.now();
    if (c.endedAt !== null || now > this.capAt(c) + GRACE_MS) throw new CallFailure(410, 'expired', 'This call has ended.');
    const name = typeof body?.name === 'string' ? body.name : '';
    const args = parseArgs(typeof body?.arguments === 'string' ? body.arguments : '');
    c.tools++;
    if (args === null) return { output: `Couldn't read the arguments for ${name || 'that tool'}: send them as a JSON object.` };
    const result = await runTool(this.deps, { workspaceId: c.session.workspaceId, name, args, now });
    if (result.action) c.actions.push(result.action);
    return result;
  }

  /** `POST /calls/:id/end`: the summary into the Workspace agent chat, and the usage line. A second end is a no-op. */
  async end(id: string, body: Partial<CallEndRequest> | null | undefined): Promise<CallEndResult> {
    const c = this.record(id);
    if (c.endedAt !== null) return { ended: true, summaryPosted: false };
    const now = this.now();
    c.endedAt = now;
    const reason = body?.reason === 'timeout' || body?.reason === 'error' ? body.reason : 'user';
    this.usage(c, reason, now);
    const summary = callSummary({ durationMs: now - c.session.startedAt, reason, transcript: cleanTranscript(body?.transcript), actions: c.actions, costUsd: callCostUsd(this.billedMs(c, now)) });
    if (!summary) return { ended: true, summaryPosted: false };
    try {
      await this.deps.messageWorkspaceAgent(c.session.workspaceId, summary);
      return { ended: true, summaryPosted: true };
    } catch (err) {
      this.log(`[calls] ${c.session.id} summary not posted: ${(err as Error).message}`);
      return { ended: true, summaryPosted: false };
    }
  }
}
