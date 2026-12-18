import fs from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { EnrichSettings, RequestRecord, SessionOutcome, WorkKind } from '@shephrd/shared';
import { config } from '../config.ts';
import { isReadOnlyCommand } from './shell-rules.ts';
import { headlessEnv, spawnHeadless } from './scope.ts';

/**
 * Prompt enrichment: a short, read-only Agent SDK pass over the Workspace's repo between the Workspace agent's refined
 * prompt and a new Session, so the Session starts with the files, docs, PRs and pitfalls already found instead of
 * rediscovering them. It only ever APPENDS an advisory `## Context Shephrd found` block; the prompt itself is never
 * changed. It runs beside the rest of the spawn (fetch, worktree, box), which waits for it only to write the brief
 * (`sessions.ts`). One query per spawn, no subagents, few turns, a time-box and an output cap. Anything that goes wrong
 * (timeout, SDK missing, an empty answer) yields `null` and the Session starts with the original prompt: spawning never
 * fails because of enrichment.
 */

export const ENRICH_HEADING = '## Context Shephrd found';
export const ENRICH_MAX_CHARS = 4000;
/** Salvage gets its own short time box after the main pass ran out of turns or time. */
export const ENRICH_SALVAGE_SECONDS = 25;
/** What the pass keeps of its own tool results to feed the salvage call. */
const NOTES_MAX_CHARS = 24_000;
export const DEFAULT_ENRICH_SETTINGS: EnrichSettings = { enabled: true, model: 'claude-sonnet-5-5', timeoutSeconds: 75 };

const file = () => path.join(config.dataDir, 'enrich.json');

export function readEnrichSettings(): EnrichSettings {
  try {
    return { ...DEFAULT_ENRICH_SETTINGS, ...parseEnrichSettings(JSON.parse(fs.readFileSync(file(), 'utf8'))) };
  } catch {
    return { ...DEFAULT_ENRICH_SETTINGS };
  }
}

export function writeEnrichSettings(s: EnrichSettings): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), `${JSON.stringify(s, null, 2)}\n`);
}

/** The valid fields of a settings body (the rest are dropped); null when it isn't an object. */
export function parseEnrichSettings(raw: unknown): Partial<EnrichSettings> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { enabled, model, timeoutSeconds } = raw as Record<string, unknown>;
  const out: Partial<EnrichSettings> = {};
  if (typeof enabled === 'boolean') out.enabled = enabled;
  if (typeof model === 'string' && model.trim()) out.model = model.trim();
  if (typeof timeoutSeconds === 'number' && timeoutSeconds >= 10 && timeoutSeconds <= 300) out.timeoutSeconds = Math.round(timeoutSeconds);
  return out;
}

export interface EnrichInput {
  prompt: string;
  kind: WorkKind;
  outcome: SessionOutcome;
  workspaceName: string;
  /** The repo checkout the query runs in (read-only). */
  cwd: string;
  /** Recent requests of this Workspace (the ledger), newest first. */
  recent?: Pick<RequestRecord, 'id' | 'text' | 'status' | 'prs'>[];
}

/** What runs the query: the SDK in production, a stub in tests. Resolves to the model's text. It appends what it finds to `notes` as it goes, for the salvage call. */
export type EnrichRunner = (a: { system: string; user: string; cwd: string; model: string; signal: AbortSignal; notes: string[] }) => Promise<string>;
/** One final tool-less call: write the addendum from what the pass found before it ran out of turns or time. Resolves to the text. */
export type EnrichSalvager = (a: { system: string; user: string; notes: string[]; cwd: string; model: string; signal: AbortSignal }) => Promise<string>;

const SYSTEM = [
  'You prepare a context addendum for a coding agent that is about to start work in this repository. You are read-only: use Read, Grep, Glob and read-only shell (git log, git show, gh pr list/view). Never edit anything.',
  'Be fast and concrete: make at most 5 tool calls in total (batch independent ones in one turn), then STOP searching and write the addendum. An answer from partial findings beats running out of turns with none. Do NOT rewrite, restate or second-guess the task prompt; only add facts you verified in the repo.',
  `Answer with Markdown only (no preamble), at most ~${ENRICH_MAX_CHARS - 500} characters, using only the sections that have real content:`,
  '- **Relevant code**: files and symbols with paths (path:line when you know it)',
  '- **Docs to read**: the docs/overview/STRUCTURE_*.md files for the packages touched, and CONTEXT.md terms if relevant',
  '- **Related work**: open or recent PRs and earlier requests that touch the same area (number, title, one line)',
  '- **Already exists**: behavior in the code that already does part of the ask',
  '- **Pitfalls**: likely traps (wire types + Swift mirrors, guard.ts, ports, erasable syntax…)',
  '- **Acceptance criteria**: only if the prompt has none; 3–6 checkable bullets',
  '- **Skills that apply**: installed skills (look in .claude/skills/) that fit',
].join('\n');

function userMessage(i: EnrichInput): string {
  const recent = (i.recent ?? []).slice(0, 8).map((r) => `- ${r.id} [${r.status}] ${r.text.slice(0, 140)}${r.prs.length ? ` (PR ${r.prs.map((p) => `#${p.number ?? '?'}`).join(', ')})` : ''}`);
  return [
    `Workspace: ${i.workspaceName}. Work kind: ${i.kind}. Outcome: ${i.outcome}.`,
    recent.length ? `Recent requests in this Workspace's ledger:\n${recent.join('\n')}` : '',
    `The task prompt the Session will receive:\n<prompt>\n${i.prompt}\n</prompt>`,
  ].filter(Boolean).join('\n\n');
}

/** Read-only tools only; the shell is limited to `isReadOnlyCommand` (no fetch, no redirects, no substitutions). */
const canUseTool = async (name: string, input: Record<string, unknown>) => {
  if (name === 'Read' || name === 'Grep' || name === 'Glob') return { behavior: 'allow' as const, updatedInput: input };
  if (name === 'Bash') {
    const cmd = String(input.command ?? '');
    if (isReadOnlyCommand(cmd) && !/\bgit\s+(-C\s+\S+\s+)?fetch\b|\bherdr\b/.test(cmd)) return { behavior: 'allow' as const, updatedInput: input };
  }
  return { behavior: 'deny' as const, message: 'Enrichment is read-only: Read, Grep, Glob, git log/show/diff and gh pr list/view only.' };
};

/**
 * The SDK options of the pass. Auth is the machine's Claude Code login, exactly as `askHaiku`, the Workspace agent and
 * the supervisor have it: `headlessEnv()` is `process.env` minus the herdr pane identity, and no API key is set or required.
 */
export function enrichQueryOptions(a: { system: string; cwd: string; model: string; abortController: AbortController }) {
  return {
    model: a.model,
    cwd: a.cwd,
    maxTurns: config.enrichMaxTurns,
    tools: ['Read', 'Grep', 'Glob', 'Bash'],
    permissionMode: 'dontAsk' as const,
    canUseTool,
    systemPrompt: a.system,
    persistSession: false,
    settingSources: [],
    env: headlessEnv(),
    spawnClaudeCodeProcess: spawnHeadless,
    abortController: a.abortController,
  };
}

export const sdkRunner: EnrichRunner = async ({ system, user, cwd, model, signal, notes }) => {
  const q = query({ prompt: user, options: enrichQueryOptions({ system, cwd, model, abortController: linkedAbort(signal) }) });
  let out = '';
  for await (const m of q) {
    if (m.type === 'result') {
      if (m.subtype === 'success') out = m.result;
      else throw new Error(`Claude Code returned an error result: ${m.subtype === 'error_max_turns' ? 'Reached maximum number of turns' : m.subtype}`);
    } else if (m.type === 'assistant') {
      for (const b of m.message.content) {
        if (b.type === 'text' && b.text.trim()) notes.push(b.text.trim());
        else if (b.type === 'tool_use') notes.push(`[tool call] ${b.name} ${JSON.stringify(b.input).slice(0, 200)}`);
      }
    } else if (m.type === 'user' && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (b.type === 'tool_result') notes.push(`[tool result]\n${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}`.slice(0, 3000));
      }
    }
  }
  return out;
};

/** The salvage call: no tools, one turn, the findings so far in the prompt. Same login and options as `askHaiku`. */
export const sdkSalvager: EnrichSalvager = async ({ system, user, notes, cwd, model, signal }) => {
  const found = clipNotes(notes);
  const prompt = `${user}\n\nYou ran out of budget while exploring. Here is what you found so far:\n<findings>\n${found}\n</findings>\n\nNow write the addendum from these findings only, in the format above. Do not call tools; leave out any section you have no verified facts for.`;
  const q = query({ prompt, options: { model, cwd, maxTurns: 1, tools: [], systemPrompt: system, persistSession: false, settingSources: [], env: headlessEnv(), spawnClaudeCodeProcess: spawnHeadless, abortController: linkedAbort(signal) } });
  let out = '';
  for await (const m of q) if (m.type === 'result' && m.subtype === 'success') out = m.result;
  return out;
};

function linkedAbort(signal: AbortSignal): AbortController {
  const ac = new AbortController();
  if (signal.aborted) ac.abort();
  else signal.addEventListener('abort', () => ac.abort(), { once: true });
  return ac;
}

/** The newest findings that fit the cap (the end of the exploration is the most specific). */
function clipNotes(notes: string[]): string {
  const joined = notes.join('\n\n');
  return joined.length > NOTES_MAX_CHARS ? joined.slice(joined.length - NOTES_MAX_CHARS) : joined;
}

/** Trim the model's answer to the cap, on a line boundary, and drop a heading it may have added itself. */
export function cleanAddendum(raw: string, max = ENRICH_MAX_CHARS): string | null {
  let t = raw.trim().replace(/^#{1,3}\s*Context Shephrd found\s*\n+/i, '').trim();
  if (!t) return null;
  if (t.length > max) {
    t = t.slice(0, max);
    const nl = t.lastIndexOf('\n');
    if (nl > max * 0.6) t = t.slice(0, nl);
    t = `${t.trimEnd()}\n…(truncated)`;
  }
  return t;
}

/**
 * The addendum for a prompt, or null (disabled, failed, empty). When the pass runs out of turns or time with findings
 * in hand, one tool-less salvage call writes the addendum from them instead of discarding everything. Logs one line
 * (success with size and duration, or the reason it was skipped). Never throws.
 */
export async function enrichPrompt(
  input: EnrichInput,
  opts: { settings?: EnrichSettings; runner?: EnrichRunner; salvager?: EnrichSalvager; log?: (line: string) => void; /** The spawn failed: stop the pass, no salvage, null. */ signal?: AbortSignal } = {},
): Promise<string | null> {
  const settings = opts.settings ?? readEnrichSettings();
  if (!settings.enabled || opts.signal?.aborted) return null;
  const log = opts.log ?? ((l: string) => console.warn(l));
  const started = Date.now();
  const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  const user = userMessage(input);
  const notes: string[] = [];
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let cancel = () => {};
  const timeout = new Promise<never>((_, reject) => {
    cancel = () => {
      ac.abort();
      reject(new Error('the spawn was cancelled'));
    };
    opts.signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`timed out after ${settings.timeoutSeconds}s`));
    }, settings.timeoutSeconds * 1000);
  });
  const done = (raw: string, how: string): string | null => {
    const addendum = cleanAddendum(raw);
    if (addendum) log(`[enrich] ok${how}: ${Buffer.byteLength(addendum)} bytes in ${took()}`);
    else log('[enrich] empty answer; spawning with the original prompt');
    return addendum;
  };
  try {
    const raw = await Promise.race([(opts.runner ?? sdkRunner)({ system: SYSTEM, user, cwd: input.cwd, model: settings.model, signal: ac.signal, notes }), timeout]);
    return done(raw, '');
  } catch (err) {
    const reason = (err as Error).message;
    if (opts.signal?.aborted) {
      log(`[enrich] stopped after ${took()}: ${reason}`);
      return null;
    }
    if (!notes.length) {
      log(`[enrich] skipped (${reason}); spawning with the original prompt`);
      return null;
    }
    try {
      const sc = new AbortController();
      const t = setTimeout(() => sc.abort(), ENRICH_SALVAGE_SECONDS * 1000);
      opts.signal?.addEventListener('abort', () => sc.abort(), { once: true });
      try {
        const raw = await (opts.salvager ?? sdkSalvager)({ system: SYSTEM, user, notes, cwd: input.cwd, model: settings.model, signal: sc.signal });
        return done(raw, ` (salvaged after: ${reason})`);
      } finally {
        clearTimeout(t);
      }
    } catch (err2) {
      log(`[enrich] skipped (${reason}; salvage failed: ${(err2 as Error).message}); spawning with the original prompt`);
      return null;
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', cancel);
  }
}

/** The prompt with the addendum appended under its heading. The original text comes first, byte for byte. */
export function withEnrichment(prompt: string, addendum: string | null): string {
  if (!addendum) return prompt;
  return `${prompt}\n\n${ENRICH_HEADING}\n_Advisory, found by a read-only pass over the repo before you started. It adds to the instructions above and never replaces them; verify before relying on it._\n\n${addendum}`;
}
