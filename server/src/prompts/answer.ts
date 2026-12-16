import { TerminalUnavailable, promptTerminal, type PromptTerminal } from '../cloud/box-terminal.ts';
import type { PromptParser } from './parse.ts';
import { inputFor, parseScreen } from './screen.ts';

/**
 * Answering a blocked agent's prompt from the app, the way ovis (github.com/devswha/ovis, `server/prompt.ts`) does:
 * read the prompt fresh, find the options on the screen, move the cursor with arrow keys and press Enter. An option's
 * number is never typed: many menus (Claude Code's folder trust, for one) aren't numbered, and a digit does nothing.
 *
 * Staleness: the parsed prompt must still be the one on screen (`expect`, the question the app showed), or the answer
 * is refused with `PromptChanged` (409) rather than pressing keys into a different dialog.
 *
 * Where: through the prompt terminal (`cloud/box-terminal.ts`). A cloud Session's pane is read and answered in its box,
 * never by typing into its mirror tab, so a dropped tab doesn't stop an answer; an unreachable box, a box shell (Claude
 * Code exited) or a screen that changed before the keys is a `PromptChanged` (409), with nothing typed. On a cloud pane
 * `expect` is required whenever the prompt has a question.
 */

export class PromptChanged extends Error {}

// `❭` is Devin's cursor.
const CURSOR = /^\s*(❯|›|❭|>|→|●|◉|\*)\s/;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Where each option's label sits on the screen, and which one the cursor is on. */
export function locateOptions(screen: string, labels: string[]): { lines: number[]; cursor: number } | null {
  const rows = screen.split('\n');
  const lines: number[] = [];
  // Options are listed in order near the bottom: search upward from the end, each above the next.
  let limit = rows.length;
  for (let i = labels.length - 1; i >= 0; i--) {
    const want = norm(labels[i]!);
    let found = -1;
    for (let r = limit - 1; r >= Math.max(0, limit - 40); r--) {
      if (norm(rows[r]!.replace(CURSOR, '').replace(/^\s*\d+([.)]\s*|\s+)/, '')).startsWith(want.slice(0, 40))) {
        found = r;
        break;
      }
    }
    if (found < 0) return null;
    lines[i] = found;
    limit = found;
  }
  const cursor = lines.findIndex((r) => CURSOR.test(rows[r]!));
  return { lines, cursor: cursor < 0 ? 0 : cursor };
}

export async function answerPrompt(
  prompts: PromptParser,
  paneId: string,
  answer: { optionIndex?: number; text?: string; expect?: string },
  terminal: PromptTerminal = promptTerminal,
): Promise<{ keys: string[] }> {
  try {
    return await answerOn(terminal, prompts, paneId, answer);
  } catch (err) {
    // A cloud Session's box that can't be reached, isn't running Claude Code, or whose screen moved: nothing was typed.
    if (err instanceof TerminalUnavailable) throw new PromptChanged(err.message);
    throw err;
  }
}

async function answerOn(terminal: PromptTerminal, prompts: PromptParser, paneId: string, answer: { optionIndex?: number; text?: string; expect?: string }): Promise<{ keys: string[] }> {
  // Read through the terminal (a cloud pane in its box): an exited agent or an unreachable box is `failed` here.
  const parsed = await prompts.prompt(paneId);
  if (parsed.status === 'failed' && (await terminal.boxOf(paneId).catch(() => null))) throw new PromptChanged(parsed.error);
  if (parsed.status !== 'ready' || !parsed.prompt) throw new PromptChanged('the agent is not waiting on a prompt right now');
  const p = parsed.prompt;
  const cloud = (await terminal.boxOf(paneId)) !== null;
  // On a cloud pane the question the app showed is required: an answer must never land on a prompt nobody looked at.
  if (cloud && p.question && !answer.expect) throw new PromptChanged('the prompt has a question the app did not send; look again');
  if (answer.expect && p.question && norm(answer.expect) !== norm(p.question)) throw new PromptChanged('the prompt changed; look again');

  if (typeof answer.text === 'string') {
    if (!p.freeText) throw new PromptChanged('this prompt takes one of its options, not text');
    // A local pane is typed into as before (no re-read); a cloud pane's box checks the tail it is typing over.
    const tail = cloud ? (await terminal.read(paneId, { lines: 60, requireBox: true })).tail : '';
    await terminal.input(paneId, [{ text: answer.text }, { keys: ['enter'] }], tail);
    prompts.forget(paneId);
    return { keys: ['<text>', 'enter'] };
  }

  const i = answer.optionIndex;
  if (typeof i !== 'number' || i < 0 || i >= p.options.length) throw new PromptChanged('no such option');
  const read = await terminal.read(paneId, { lines: 60, requireBox: true });
  const screen = read.text;
  // A prompt screen.ts reads (a menu, a y/n question): typed its way (y/n takes `y` + Enter, not arrows).
  const known = parseScreen(screen);
  if (known.kind !== 'unknown' && known.options.length === p.options.length && known.options.every((o, n) => o.label === p.options[n]!.label)) {
    const steps = inputFor(known, { option: i });
    const keys: string[] = [];
    for (const step of steps) keys.push(...('text' in step ? [step.text] : step.keys));
    await terminal.input(paneId, steps, read.tail);
    prompts.forget(paneId);
    return { keys };
  }
  const where = locateOptions(screen, p.options.map((o) => o.label));
  let keys: string[];
  if (where) {
    const d = i - where.cursor;
    keys = [...Array(Math.abs(d)).fill(d > 0 ? 'down' : 'up'), 'enter'];
  } else if (/^\d$/.test(p.options[i]!.key)) {
    // The options aren't on screen as labels (a compact numbered menu): the number is all there is.
    keys = [p.options[i]!.key];
  } else {
    throw new PromptChanged("couldn't find the options on the agent's screen");
  }
  // A digit is text to a box (tmux key names are only for named keys); herdr takes it as a key, as before.
  await terminal.input(paneId, cloud && /^\d$/.test(keys[0]!) ? [{ text: keys[0]! }] : [{ keys }], read.tail);
  prompts.forget(paneId);
  return { keys };
}
