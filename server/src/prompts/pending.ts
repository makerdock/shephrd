import { randomUUID } from 'node:crypto';
import { HOST_CLI_TOOL, PROD_MARK } from '../hostcli/policy.ts';
import type { AttentionItem, Orchestrator, PendingPrompt, PendingPromptAnswer, PendingPromptLayout, PendingPromptOption, PendingPromptQuestion } from '@shephrd/shared';

/**
 * Prompts a Claude Code Session is waiting on, as structured data from the shephrd plugin's hooks
 * (`plugins/claude-code/hooks/prompt.mjs`), answered from the app without typing a single key:
 *
 * - AskUserQuestion: a PreToolUse hook gets the tool's `questions` and, once the user picks, returns
 *   `permissionDecision: "allow"` with `updatedInput: {questions, answers}` (https://code.claude.com/docs/en/hooks,
 *   "Tools that require user interaction"), so the tool runs with the user's answer and no menu shows.
 * - A permission request: a PermissionRequest hook gets the tool and its input, and returns `decision.behavior`
 *   `allow` (with `updatedPermissions` from Claude Code's own `permission_suggestions` for "don't ask again") or `deny`.
 *
 * The hook registers the prompt (`open`), then long-polls (`poll`) until the app answers (`answer`) or its own deadline
 * passes, when it calls `close` and prints nothing: Claude Code then shows its normal terminal prompt. A prompt is live
 * only while its hook keeps polling (`STALE_MS`), so a hook that was killed (Esc in the terminal, its timeout) takes its
 * card with it. Nothing here is persisted: a prompt lives exactly as long as the hook process holding it.
 *
 * The hook keeps the raw tool input; the server only sends back which options were picked (by index), so what Claude
 * Code gets is never a redacted copy.
 */

/** What the hook turns into its hook output. Indices are 0-based. */
export type PromptResolution =
  | { kind: 'question'; picks: ({ options: number[] } | { text: string })[] }
  | { kind: 'question'; dismiss: true }
  | { kind: 'permission'; behavior: 'allow'; always: boolean; /** Who answered (`user`, `workspace-agent`), when the asker wants to know (host_cli's audit). */ by?: string }
  | { kind: 'permission'; behavior: 'deny'; message: string; interrupt: boolean };

/** The part of a hook's stdin this needs (PreToolUse on AskUserQuestion, or PermissionRequest). */
export interface PromptHookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  permission_suggestions?: unknown;
}

export class PromptError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A hook polls at least this often; one not heard from for longer has gone (killed, timed out, interrupted). */
export const POLL_MS = 20_000;
export const STALE_MS = 30_000;
/** How long an answer waits for the hook to collect it before it is reported as not delivered. */
const DELIVER_MS = 5_000;
const MAX_TEXT = 4000;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ---- Building the prompt from the hook input (pure) ---------------------------------------------------------------

/** The longest option label that still fits on a compact button; a longer one makes the question use boxes. */
export const BUTTON_LABEL_MAX = 32;

/**
 * How the app lays a question's options out. Compact `buttons` (wrapping onto the next line) only when every option is
 * a short label with nothing under it and one pick answers it; otherwise `boxes`: one full-width box per option with
 * its label and description, checkboxes when it takes several picks. Decided here once, so the Mac and the iPhone agree.
 */
export function promptLayout(options: PendingPromptOption[], multiSelect: boolean): PendingPromptLayout {
  if (multiSelect) return 'boxes';
  if (options.some((o) => o.description || o.label.length > BUTTON_LABEL_MAX)) return 'boxes';
  return 'buttons';
}

/** AskUserQuestion's `questions[]` → our questions; null when the input isn't that shape. */
export function readQuestions(input: unknown): PendingPromptQuestion[] | null {
  const qs = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(qs) || qs.length === 0) return null;
  const out: PendingPromptQuestion[] = [];
  for (const q of qs as Record<string, unknown>[]) {
    const question = str(q?.question);
    if (!question || !Array.isArray(q.options)) return null;
    const options: PendingPromptOption[] = [];
    for (const o of q.options as Record<string, unknown>[]) {
      const label = str(o?.label);
      if (!label) return null;
      options.push({ n: options.length + 1, label, description: str(o.description) });
    }
    const multiSelect = q.multiSelect === true;
    out.push({ header: str(q.header), question, options, multiSelect, layout: promptLayout(options, multiSelect) });
  }
  return out;
}

type Suggestion = { type?: unknown; rules?: unknown; behavior?: unknown; directories?: unknown; mode?: unknown; destination?: unknown };

/**
 * The `permission_suggestions` "Yes, and don't ask again" may apply: allow rules, extra directories, and accept-edits
 * mode. Anything that widens permissions further (`bypassPermissions`, `dontAsk`, `auto`, removing deny rules) is never
 * passed on. Mirrored in `plugins/claude-code/hooks/prompt.mjs` (`safeSuggestions`); change both together.
 */
export function safeSuggestions(raw: unknown): Suggestion[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Suggestion[]).filter((s) => {
    if (!s || typeof s !== 'object') return false;
    if (s.type === 'addRules') return s.behavior === 'allow' && Array.isArray(s.rules) && s.rules.length > 0;
    if (s.type === 'addDirectories') return Array.isArray(s.directories) && s.directories.length > 0;
    if (s.type === 'setMode') return s.mode === 'acceptEdits';
    return false;
  });
}

/** What the safe suggestions add, in words: `Bash(npm run lint:*)`, `access to /tmp/x`, `accept edits`. */
export function describeSuggestions(list: Suggestion[]): string | null {
  const parts: string[] = [];
  for (const s of list) {
    if (s.type === 'addRules') {
      for (const r of s.rules as { toolName?: unknown; ruleContent?: unknown }[]) {
        const tool = str(r?.toolName);
        if (tool) parts.push(str(r.ruleContent) ? `${tool}(${str(r.ruleContent)})` : tool);
      }
    } else if (s.type === 'addDirectories') {
      parts.push(`access to ${(s.directories as unknown[]).filter((d) => typeof d === 'string').join(', ')}`);
    } else if (s.type === 'setMode') {
      parts.push('accept edits');
    }
  }
  return parts.length ? parts.join(', ') : null;
}

/** The title, what's being asked for in words, and the exact thing it would run or touch. */
export function describeTool(tool: string, input: unknown): { title: string; body: string; command: string | null } {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const file = str(i.file_path) ?? str(i.notebook_path);
  const base = file ? file.split('/').pop()! : null;
  switch (tool) {
    case 'Bash':
      return { title: 'Run a command?', body: str(i.description) ?? 'Claude wants to run this command.', command: str(i.command) };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { title: `Edit ${base ?? 'a file'}?`, body: 'Claude wants to edit this file.', command: file };
    case 'Write':
      return { title: `Write ${base ?? 'a file'}?`, body: 'Claude wants to create or overwrite this file.', command: file };
    case 'Read':
      return { title: `Read ${base ?? 'a file'}?`, body: 'Claude wants to read this file.', command: file };
    case 'WebFetch':
      return { title: 'Fetch a web page?', body: str(i.prompt) ?? 'Claude wants to fetch this URL.', command: str(i.url) };
    case 'WebSearch':
      return { title: 'Search the web?', body: 'Claude wants to search for this.', command: str(i.query) };
    case 'ExitPlanMode':
      return { title: 'Approve the plan?', body: cut(str(i.plan) ?? 'Claude is ready to leave plan mode.', MAX_TEXT), command: null };
    // An outward Composio call held by the Composio MCP proxy (composio/proxy.ts), not by a hook: its title is built there.
    // A cloud Session's host_cli call that changes something, held by hostcli/approve.ts: the exact command and where it runs.
    case HOST_CLI_TOOL: {
      const prod = i.prod === true;
      return {
        title: `${prod ? `${PROD_MARK}: ` : ''}${str(i.name) ?? 'Run a command'} on the Shephrd server?`,
        body: `${str(i.effect) ?? 'A cloud Session wants to run this command'} on the Shephrd server, with its own login. Project: ${str(i.project) ?? 'unknown'}.${prod ? ' This can change production: only you can approve it.' : ''}`,
        command: str(i.detail),
      };
    }
    case 'Composio':
      return { title: str(i.title) ?? 'Act in an outside app with Composio?', body: 'Claude wants to act in an outside app through Composio. Nothing is sent until you say yes.', command: str(i.detail) };
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const json = Object.keys(i).length ? cut(JSON.stringify(i, null, 2), 2000) : null;
  if (mcp) return { title: `Use ${mcp[2]} (${mcp[1]})?`, body: `Claude wants to call the ${mcp[1]} MCP tool ${mcp[2]}.`, command: json };
  return { title: `Use ${tool}?`, body: `Claude wants to use ${tool}.`, command: json };
}

/** The hook input as a prompt, or null when it isn't one we answer (any other tool's PreToolUse, a bad shape). */
export function promptFromHook(h: PromptHookInput, paneId: string, now: number, waitMs: number, id: string = randomUUID()): PendingPrompt | null {
  const tool = str(h.tool_name);
  if (!tool) return null;
  const base = { id, paneId, createdAt: now, expiresAt: now + waitMs, freeText: true };
  if (h.hook_event_name === 'PreToolUse') {
    if (tool !== 'AskUserQuestion') return null;
    const questions = readQuestions(h.tool_input);
    if (!questions) return null;
    const q = questions[0]!;
    return { ...base, kind: 'question', title: q.header ?? 'Question', body: q.question, options: q.options, multiSelect: q.multiSelect, questions, tool: null, command: null, alwaysRule: null };
  }
  if (h.hook_event_name === 'PermissionRequest') {
    // Its PreToolUse hook answers AskUserQuestion; a permission card for it would ask twice.
    if (tool === 'AskUserQuestion') return null;
    const d = describeTool(tool, h.tool_input);
    const always = describeSuggestions(safeSuggestions(h.permission_suggestions));
    const options: PendingPromptOption[] = [{ n: 1, label: 'Yes', description: null, effect: 'allow' }];
    if (always) options.push({ n: 2, label: "Yes, and don't ask again", description: `Allows ${always} from now on`, effect: 'allow-always' });
    options.push({ n: options.length + 1, label: 'No', description: 'Type below to tell Claude what to do instead', effect: 'deny' });
    const question: PendingPromptQuestion = { header: tool, question: d.title, options, multiSelect: false, layout: 'boxes' };
    return { ...base, kind: 'permission', title: d.title, body: d.body, options, multiSelect: false, questions: [question], tool, command: d.command, alwaysRule: always };
  }
  return null;
}

/** The app's answer, checked against the prompt, as what the hook will do. Throws `PromptError(400)`. */
export function resolve(p: PendingPrompt, a: PendingPromptAnswer): PromptResolution {
  if (a.cancel === true) {
    return p.kind === 'question'
      ? { kind: 'question', dismiss: true }
      : { kind: 'permission', behavior: 'deny', message: 'The user cancelled this request from Shephrd. Stop and wait for their instructions.', interrupt: true };
  }
  const answers = Array.isArray(a.answers) ? a.answers : [];
  const text = (v: unknown) => {
    if (typeof v !== 'string' || !v.trim()) return null;
    if (v.length > MAX_TEXT) throw new PromptError(400, `text is limited to ${MAX_TEXT} characters`);
    return v.trim();
  };
  if (p.kind === 'permission') {
    if (answers.length !== 1) throw new PromptError(400, 'a permission takes exactly one answer');
    const t = text(answers[0]!.text);
    if (t) return { kind: 'permission', behavior: 'deny', message: `The user said no, and: ${t}`, interrupt: false };
    const n = answers[0]!.choices?.length === 1 ? answers[0]!.choices[0] : undefined;
    const opt = p.options.find((o) => o.n === n);
    if (!opt) throw new PromptError(400, `pick one of options ${p.options.map((o) => o.n).join(', ')}`);
    if (opt.effect === 'deny') return { kind: 'permission', behavior: 'deny', message: 'The user said no from Shephrd.', interrupt: false };
    return { kind: 'permission', behavior: 'allow', always: opt.effect === 'allow-always' };
  }
  if (answers.length !== p.questions.length) throw new PromptError(400, `answer all ${p.questions.length} question(s), in order`);
  const picks = p.questions.map((q, i) => {
    const t = text(answers[i]!.text);
    if (t) return { text: t };
    const choices = answers[i]!.choices ?? [];
    if (!Array.isArray(choices) || choices.length === 0) throw new PromptError(400, `question ${i + 1}: pick an option or type an answer`);
    if (!q.multiSelect && choices.length > 1) throw new PromptError(400, `question ${i + 1} takes one option`);
    const idx = [...new Set(choices)].map((n) => {
      const at = q.options.findIndex((o) => o.n === n);
      if (at < 0) throw new PromptError(400, `question ${i + 1} has no option ${n}`);
      return at;
    });
    return { options: idx.sort((x, y) => x - y) };
  });
  return { kind: 'question', picks };
}

/** A host_cli approval for a production change: the Workspace agent may not answer it for the user. */
export const isProdHostCli = (p: PendingPrompt) => p.tool === HOST_CLI_TOOL && p.title.includes(`${PROD_MARK}:`);

/** An Orchestrator's pending prompt as its Needs-you card (`prompt:<id>`, kind `blocked`), or null when it has none. */
export function promptCard(workspaceId: string, o: Orchestrator): AttentionItem | null {
  const pp = o.pendingPrompt;
  if (!pp) return null;
  const who = o.agents.some((a) => a.paneId === pp.paneId) ? o.name : `A Worker of ${o.name}`;
  return {
    id: `prompt:${pp.id}`,
    workspaceId,
    kind: 'blocked',
    title: pp.kind === 'permission' ? `${who}: ${pp.title}` : `${who}: ${pp.body}`,
    summary: pp.kind === 'permission' ? (pp.command ? `${pp.body} ${pp.command}` : pp.body) : pp.questions.length > 1 ? `${pp.questions.length} questions` : pp.title,
    at: pp.createdAt,
    orchestratorId: o.id,
    paneId: pp.paneId,
    requestId: o.session?.requestId ?? null,
    pr: null,
    options: pp.options.map((x) => ({ key: String(x.n), label: x.label, description: x.description })),
    actions: ['answer', 'open'],
    prompt: pp,
  };
}

// ---- The live prompts --------------------------------------------------------------------------------------------

type Entry = {
  prompt: PendingPrompt;
  lastPoll: number;
  resolution: PromptResolution | null;
  /** The hook's open poll, if any. */
  waiter: ((r: PromptResolution | 'pending' | 'gone') => void) | null;
  /** Resolves when the hook took the answer. */
  delivered: (() => void) | null;
};

export class PendingPrompts {
  private entries = new Map<string, Entry>();
  private readonly now: () => number;
  /** Called whenever the set of live prompts changes (the fleet republishes state and cards). */
  onChange: () => void = () => {};

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A hook registered a prompt. A pane waits on one prompt at a time: an older one on it is gone. */
  open(h: PromptHookInput, paneId: string, waitMs: number): PendingPrompt | null {
    const p = promptFromHook(h, paneId, this.now(), waitMs);
    if (!p) return null;
    for (const [id, e] of this.entries) if (e.prompt.paneId === paneId) this.drop(id, e);
    this.entries.set(p.id, { prompt: p, lastPoll: this.now(), resolution: null, waiter: null, delivered: null });
    this.onChange();
    return p;
  }

  /** The hook asks for its answer: resolves at once with one, else after `ms` with `pending`; `gone` for an unknown id. */
  poll(id: string, ms = POLL_MS): Promise<PromptResolution | 'pending' | 'gone'> {
    const e = this.entries.get(id);
    if (!e) return Promise.resolve('gone');
    e.lastPoll = this.now();
    if (e.resolution) return Promise.resolve(this.take(id, e));
    e.waiter?.('pending');
    return new Promise((done) => {
      const timer = setTimeout(() => {
        if (e.waiter === finish) e.waiter = null;
        e.lastPoll = this.now();
        done('pending');
      }, ms);
      const finish = (r: PromptResolution | 'pending' | 'gone') => {
        clearTimeout(timer);
        done(r);
      };
      e.waiter = finish;
    });
  }

  /**
   * The app answered. Resolves once the hook has taken the answer, i.e. the prompt is gone from the Session; throws
   * `PromptError(409)` when it is no longer waiting (answered in the terminal, timed out, interrupted) or the hook
   * didn't collect the answer within a few seconds, and `400` for an answer that doesn't fit the prompt.
   */
  async answer(id: string, a: PendingPromptAnswer, deliverMs = DELIVER_MS, by = 'user'): Promise<{ prompt: PendingPrompt; resolution: PromptResolution }> {
    const e = this.live(id);
    if (!e) throw new PromptError(409, 'This prompt is no longer waiting: it was answered in the terminal, timed out, or was interrupted.');
    if (e.resolution) throw new PromptError(409, 'This prompt was already answered.');
    const resolution = resolve(e.prompt, a);
    if (resolution.kind === 'permission' && resolution.behavior === 'allow') resolution.by = by;
    e.resolution = resolution;
    const taken = new Promise<boolean>((done) => {
      const timer = setTimeout(() => done(false), deliverMs);
      e.delivered = () => {
        clearTimeout(timer);
        done(true);
      };
    });
    if (e.waiter) {
      const w = e.waiter;
      e.waiter = null;
      w(this.take(id, e));
    }
    if (!(await taken)) {
      this.drop(id, e);
      throw new PromptError(409, "The Session's terminal stopped waiting before it took the answer; answer it there.");
    }
    return { prompt: e.prompt, resolution };
  }

  /** The hook gave up (its deadline), or Claude Code moved on: the terminal prompt shows instead. */
  close(id: string) {
    const e = this.entries.get(id);
    if (e) this.drop(id, e);
  }

  /** The pane's turn moved on (a new prompt was typed, the turn ended): nothing on it is waiting any more. */
  clearPane(paneId: string) {
    for (const [id, e] of this.entries) if (e.prompt.paneId === paneId) this.drop(id, e);
  }

  /**
   * A tool ran on this pane (PostToolUse, `input` as activity.mjs summarises it). A permission prompt for that same call
   * was answered in the terminal: Claude Code doesn't stop a PermissionRequest hook when the user answers its dialog
   * (checked on 2.1.331), so this is how its card goes. Another tool finishing in parallel leaves it alone.
   */
  ranTool(paneId: string, tool: string | undefined, input: string | undefined) {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 80);
    for (const [id, e] of this.entries) {
      const p = e.prompt;
      if (p.paneId !== paneId || p.kind !== 'permission' || p.tool !== tool) continue;
      if (p.command && input && !norm(input).startsWith(norm(p.command)) && !norm(p.command).startsWith(norm(input))) continue;
      this.drop(id, e);
    }
  }

  get(id: string): PendingPrompt | null {
    return this.live(id)?.prompt ?? null;
  }

  /** The live prompt on any of these panes, the newest first. */
  forPanes(paneIds: string[]): PendingPrompt | null {
    let best: PendingPrompt | null = null;
    for (const [id, e] of this.entries) {
      if (!paneIds.includes(e.prompt.paneId) || !this.live(id)) continue;
      if (!best || e.prompt.createdAt > best.createdAt) best = e.prompt;
    }
    return best;
  }

  all(): PendingPrompt[] {
    return [...this.entries.keys()].map((id) => this.live(id)?.prompt).filter((p): p is PendingPrompt => !!p);
  }

  /** The entry while its hook is still there (polling now, or within `STALE_MS`) and before its deadline. */
  private live(id: string): Entry | null {
    const e = this.entries.get(id);
    if (!e) return null;
    const t = this.now();
    if (!e.waiter && t - e.lastPoll > STALE_MS) {
      this.drop(id, e);
      return null;
    }
    if (t > e.prompt.expiresAt + STALE_MS) {
      this.drop(id, e);
      return null;
    }
    return e;
  }

  private take(id: string, e: Entry): PromptResolution {
    const r = e.resolution!;
    this.entries.delete(id);
    e.delivered?.();
    this.onChange();
    return r;
  }

  private drop(id: string, e: Entry) {
    this.entries.delete(id);
    const w = e.waiter;
    e.waiter = null;
    w?.('gone');
    this.onChange();
  }
}

/** The one set of live prompts (hook routes, the fleet, the Needs-you feed). */
export const pendingPrompts = new PendingPrompts();
