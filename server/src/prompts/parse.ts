import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PaAgent, PanePrompt, PromptOption } from '@shephrd/shared';
import { config } from '../config.ts';
import { TerminalUnavailable, promptTerminal, type PromptTerminal } from '../cloud/box-terminal.ts';
import { newSession, runPrompt, type AcpxTarget } from '../pa/acpx.ts';
import { backgroundHarness } from '../pa/settings.ts';
import { parseScreen } from './screen.ts';
import { AGENT_EXITED } from '../herdr/exited.ts';

/**
 * Turns the choice a blocked agent's terminal is waiting on (Claude Code's AskUserQuestion, a permission menu,
 * a Codex approval...) into structured options, so the blocked panel can show one button per option instead of
 * raw terminal text. A screen whose prompt screen.ts recognises (a `❯` menu, a y/n question) is answered from that
 * straight away, with no model call. Any other screen goes to a model through acpx: one named, tool-less session kept warm between
 * parses (~6 s warm; the first parse also starts the harness, ~30 s). Results are cached per pane by the screen's
 * tail, so polling the endpoint never re-asks the model for a screen it has already read.
 */

/** Lines of the pane read, and of its tail that keys the cache (what's above a prompt doesn't change it). */
const SCREEN_LINES = 60;
const KEY_LINES = 30;
/** Parses per session before it is replaced, so its history never grows without bound. */
const PARSES_PER_SESSION = 20;
const TTL_SECONDS = 1800;
const TIMEOUT_SECONDS = 90;
/** The cheapest model that parses reliably; Codex and Devin run on their default. */
const MODEL: Record<PaAgent, string | null> = { claude: 'haiku', codex: null, devin: null };

const SYSTEM_PROMPT =
  'You read terminal screens and reply with one JSON object only: no prose, no code fence. You never use tools.';

function instructions(screen: string): string {
  return [
    'This is the screen of a coding agent in a terminal that is waiting for the user. Extract the choice it is waiting on.',
    'Reply with JSON only, in exactly this shape:',
    '{"question": string | null, "options": [{"key": "1", "label": string, "description": string | null}], "freeText": boolean}',
    '- "key" is the exact single keystroke that picks the option: usually its number, or a letter like "y" / "n".',
    '- "label" is the option\'s own text, without its number or the ❯ cursor. Keep markers like "(Recommended)".',
    '- "description" is the text under the option, with lines the terminal wrapped joined back into one line.',
    '- "question" is the question being asked, joined into one line, without leading │ bars.',
    '- "freeText" is true when an option lets the user type their own answer.',
    'List options in screen order and copy their wording exactly.',
    'If the screen is not waiting on a choice, reply {"question": null, "options": [], "freeText": true}.',
    '',
    '<screen>',
    screen,
    '</screen>',
  ].join('\n');
}

type Parsed = Extract<PanePrompt, { status: 'ready' }>['prompt'];

/** The model's reply as a prompt, or null when it isn't the JSON asked for. */
export function readReply(reply: string): Parsed | undefined {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { question?: unknown; options?: unknown; freeText?: unknown };
  if (!Array.isArray(r.options)) return undefined;
  const options: PromptOption[] = [];
  for (const o of r.options as { key?: unknown; label?: unknown; description?: unknown }[]) {
    if (!o || typeof o.key !== 'string' || typeof o.label !== 'string') return undefined;
    const key = o.key.trim().toLowerCase();
    if (!key) return undefined;
    options.push({ key, label: o.label.trim(), description: typeof o.description === 'string' && o.description.trim() ? o.description.trim() : null });
  }
  const question = typeof r.question === 'string' && r.question.trim() ? r.question.trim() : null;
  if (!options.length) return null;
  return { question, options, freeText: r.freeText === true };
}

export class PromptParser {
  private readonly home = path.join(config.dataDir, 'prompts', 'home');
  /** The latest result per pane, keyed by the screen tail it was parsed from. */
  private readonly cache = new Map<string, { key: string; result: PanePrompt }>();
  private queue: Promise<unknown> = Promise.resolve();
  private parses = 0;
  /** The harness the current session runs on, or null before the first parse. */
  private sessionAgent: PaAgent | null = null;

  /** True for a pane whose agent process is gone: its screen is a shell, never a prompt to parse or answer. */
  private readonly exited: (paneId: string) => Promise<boolean>;

  /** Where the screen is read: herdr for a local pane, a cloud Session's box for its mirror pane (box-terminal.ts). */
  private readonly terminal: Pick<PromptTerminal, 'read'>;

  constructor(exited: (paneId: string) => Promise<boolean> = async () => false, terminal: Pick<PromptTerminal, 'read'> = promptTerminal) {
    this.exited = exited;
    this.terminal = terminal;
    fs.mkdirSync(this.home, { recursive: true });
  }

  /**
   * The parsed prompt on `paneId`'s current screen. Returns `parsing` straight away when the screen is new and
   * starts the parse in the background; ask again to get the result.
   */
  async prompt(paneId: string): Promise<PanePrompt> {
    // A dead agent's shell is no prompt: parsing it would ask a model, and an answer would run as a command.
    if (await this.exited(paneId)) return { status: 'failed', error: AGENT_EXITED };
    let screen: string;
    try {
      screen = (await this.terminal.read(paneId, { lines: SCREEN_LINES })).text.trimEnd();
    } catch (err) {
      // A cloud Session's box that can't be read: never its mirror tab's screen instead (it may be this Mac's shell).
      if (err instanceof TerminalUnavailable) return { status: 'failed', error: err.message };
      throw err;
    }
    const key = createHash('sha1')
      .update(screen.split('\n').slice(-KEY_LINES).map((l) => l.trimEnd()).join('\n'))
      .digest('hex');
    const hit = this.cache.get(paneId);
    if (hit?.key === key) return hit.result;
    // A menu or y/n question read off the screen needs no model.
    const known = parseScreen(screen);
    if (known.kind !== 'unknown') {
      const result: PanePrompt = { status: 'ready', prompt: { question: known.question, options: known.options, freeText: known.freeText } };
      this.cache.set(paneId, { key, result });
      return result;
    }
    const entry = { key, result: { status: 'parsing' } as PanePrompt };
    this.cache.set(paneId, entry);
    const run = this.queue.then(async () => {
      // A newer screen for this pane replaced the entry while it queued: skip the stale parse.
      if (this.cache.get(paneId) !== entry) return;
      entry.result = await this.parse(screen).catch(
        (err: Error): PanePrompt => ({ status: 'failed', error: err.message }),
      );
    });
    this.queue = run.catch(() => {});
    return entry.result;
  }

  /** Drop a pane's cached result, e.g. once it's no longer blocked. */
  forget(paneId: string) {
    this.cache.delete(paneId);
  }

  private target(): AcpxTarget {
    // The PA's harness choice, when it has one; otherwise the first installed.
    const agent = backgroundHarness();
    return {
      agent,
      cwd: this.home,
      session: `shephrd-prompts-${agent}`,
      model: MODEL[agent],
      systemPrompt: SYSTEM_PROMPT,
      ttlSeconds: TTL_SECONDS,
      timeoutSeconds: TIMEOUT_SECONDS,
      mcpConfig: null,
    };
  }

  private async parse(screen: string): Promise<PanePrompt> {
    const t = this.target();
    if (this.sessionAgent !== t.agent || this.parses >= PARSES_PER_SESSION) {
      // A fresh session per server start, harness switch, or every PARSES_PER_SESSION parses.
      await newSession(t);
      this.sessionAgent = t.agent;
      this.parses = 0;
    }
    this.parses++;
    let reply = '';
    await runPrompt(t, instructions(screen), (chunk) => (reply += chunk), () => {});
    const prompt = readReply(reply);
    if (prompt === undefined) return { status: 'failed', error: "The model's reply wasn't the JSON asked for." };
    return { status: 'ready', prompt };
  }
}
