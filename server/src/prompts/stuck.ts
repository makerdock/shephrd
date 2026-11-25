import type { ScreenPrompt, ScreenPromptAnswer, ScreenPromptAnswerResult } from '@shephrd/shared';
import { readPane, sendKeys, sendText, startupMenuShown } from '../herdr/client.ts';
import { inputFor, parseScreen, screenPromptId, toScreenPrompt, type ParsedScreen, type ScreenInput } from './screen.ts';

/**
 * The terminal prompts Shephrd's agents are stuck on (screen.ts), one per pane, as cards answer them. A caller that
 * shows a blocked pane (attention.ts for a Workspace's Lead or Worker, the idea pipeline for an idea's agents) calls
 * `observe` while herdr reports it `blocked`, and `forget` once it isn't. Only an observed prompt can be answered, by
 * its id, so `POST /api/screen-prompts/:id/answer` reaches no pane Shephrd didn't put on a card.
 *
 * Answering re-reads the screen first and refuses (409) when the prompt there is no longer that one; then it types the
 * answer (screen.ts `inputFor`) and re-reads the screen for a few seconds to say whether the agent moved on.
 */

export class ScreenPromptError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface StuckIo {
  read(paneId: string): Promise<string>;
  keys(paneId: string, keys: string[]): Promise<void>;
  text(paneId: string, text: string): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const liveIo: StuckIo = {
  read: (p) => readPane(p, 60),
  keys: sendKeys,
  text: sendText,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** How long, and how often, the screen is re-read after an answer. */
const CONFIRM_MS = 5000;
const CONFIRM_EVERY_MS = 400;

type Entry = { prompt: ScreenPrompt; parsed: ParsedScreen };

export class StuckPrompts {
  private byPane = new Map<string, Entry>();
  private readonly io: StuckIo;
  private listeners = new Set<(paneId: string) => void>();

  constructor(io: StuckIo = liveIo) {
    this.io = io;
  }

  /** Call `fn` when a pane's prompt appears, changes or goes (cards are rebuilt). */
  onChange(fn: (paneId: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(paneId: string) {
    for (const fn of this.listeners) fn(paneId);
  }

  /**
   * Read `paneId`'s screen and keep the prompt on it (an `unknown` one included). Keeps `at` while it is the same prompt.
   * `menuOnly`: for a pane herdr does not report `blocked` (Codex reports its hook review `idle`), keep it only when the
   * screen shows a menu with a numbered cursor row or an "enter … esc" footer (`startupMenuShown`): anything else is the
   * agent at rest (Codex's `› Ask Codex to do anything` composer parses as a menu), so it returns null and keeps nothing.
   */
  observe(paneId: string, agent: string | null): Promise<ScreenPrompt>;
  observe(paneId: string, agent: string | null, opts?: { menuOnly?: boolean }): Promise<ScreenPrompt | null>;
  async observe(paneId: string, agent: string | null, opts: { menuOnly?: boolean } = {}): Promise<ScreenPrompt | null> {
    const screen = await this.io.read(paneId);
    const parsed = parseScreen(screen);
    if (opts.menuOnly && (parsed.kind === 'unknown' || !startupMenuShown(screen))) {
      this.forget(paneId);
      return null;
    }
    return this.keep(paneId, parsed, agent);
  }

  private keep(paneId: string, parsed: ParsedScreen, agent: string | null): ScreenPrompt {
    const before = this.byPane.get(paneId);
    const id = screenPromptId(paneId, parsed.fingerprint);
    const at = before?.prompt.id === id ? before.prompt.at : this.io.now();
    const prompt = toScreenPrompt(paneId, parsed, at, agent ?? before?.prompt.agent ?? null);
    this.byPane.set(paneId, { prompt, parsed });
    if (before?.prompt.id !== id) this.changed(paneId);
    return prompt;
  }

  /** The prompt last seen on `paneId`, if it is still being shown. */
  current(paneId: string): ScreenPrompt | null {
    return this.byPane.get(paneId)?.prompt ?? null;
  }

  /** `paneId` isn't stuck any more (herdr says so, or it is gone): its card goes. */
  forget(paneId: string) {
    if (this.byPane.delete(paneId)) this.changed(paneId);
  }

  /** Forget every pane not in `keep` (panes that closed, or that no card shows any more). */
  retain(keep: (paneId: string) => boolean) {
    for (const pane of [...this.byPane.keys()]) if (!keep(pane)) this.forget(pane);
  }

  get(id: string): ScreenPrompt | null {
    for (const e of this.byPane.values()) if (e.prompt.id === id) return e.prompt;
    return null;
  }

  /**
   * Answer prompt `id`: re-read, check it is still that prompt, type the answer, then watch the screen. Throws
   * `ScreenPromptError` 409 (gone or changed) or 400 (an answer that doesn't fit, e.g. text for a menu).
   */
  async answer(id: string, answer: ScreenPromptAnswer): Promise<ScreenPromptAnswerResult> {
    const entry = [...this.byPane.values()].find((e) => e.prompt.id === id);
    if (!entry) throw new ScreenPromptError(409, 'This prompt is no longer waiting: it was answered in the terminal, or the agent moved on.');
    const paneId = entry.prompt.paneId;
    const now = parseScreen(await this.io.read(paneId));
    if (screenPromptId(paneId, now.fingerprint) !== id) {
      this.keep(paneId, now, null);
      throw new ScreenPromptError(409, 'The prompt changed on the agent\'s screen. Look at it again.');
    }
    let input: ScreenInput[];
    try {
      input = inputFor(now, answer);
    } catch (err) {
      throw new ScreenPromptError(400, (err as Error).message);
    }
    const typed: string[] = [];
    for (const step of input) {
      if ('text' in step) {
        await this.io.text(paneId, step.text);
        typed.push('<text>');
      } else {
        await this.io.keys(paneId, step.keys);
        typed.push(...step.keys);
      }
    }
    // Did it move on? Re-read until the prompt is gone, for a few seconds.
    const deadline = this.io.now() + CONFIRM_MS;
    let after: ParsedScreen = now;
    let movedOn = false;
    while (this.io.now() < deadline) {
      await this.io.sleep(CONFIRM_EVERY_MS);
      after = parseScreen(await this.io.read(paneId).catch(() => ''));
      if (screenPromptId(paneId, after.fingerprint) !== id) {
        movedOn = true;
        break;
      }
    }
    if (movedOn) {
      // What's there now is the agent at work (or its next prompt, which the next observe picks up as a new card).
      this.forget(paneId);
      return { ok: true, keys: typed, movedOn, prompt: null };
    }
    return { ok: true, keys: typed, movedOn, prompt: entry.prompt };
  }
}

/** The one registry: attention.ts, the idea pipeline and the answer route share it. */
export const stuckPrompts = new StuckPrompts();
