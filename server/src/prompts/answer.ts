import { readPane, sendKeys, sendText } from '../herdr/client.ts';
import type { PromptParser } from './parse.ts';
import { inputFor, parseScreen } from './screen.ts';

/**
 * Answering a blocked agent's prompt from the app, the way ovis (github.com/devswha/ovis, `server/prompt.ts`) does:
 * read the prompt fresh, find the options on the screen, move the cursor with arrow keys and press Enter. An option's
 * number is never typed: many menus (Claude Code's folder trust, for one) aren't numbered, and a digit does nothing.
 *
 * Staleness: the parsed prompt must still be the one on screen (`expect`, the question the app showed), or the answer
 * is refused with `PromptChanged` (409) rather than pressing keys into a different dialog.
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
): Promise<{ keys: string[] }> {
  const parsed = await prompts.prompt(paneId);
  if (parsed.status !== 'ready' || !parsed.prompt) throw new PromptChanged('the agent is not waiting on a prompt right now');
  const p = parsed.prompt;
  if (answer.expect && p.question && norm(answer.expect) !== norm(p.question)) throw new PromptChanged('the prompt changed; look again');

  if (typeof answer.text === 'string') {
    if (!p.freeText) throw new PromptChanged('this prompt takes one of its options, not text');
    await sendText(paneId, answer.text);
    await sendKeys(paneId, ['enter']);
    prompts.forget(paneId);
    return { keys: ['<text>', 'enter'] };
  }

  const i = answer.optionIndex;
  if (typeof i !== 'number' || i < 0 || i >= p.options.length) throw new PromptChanged('no such option');
  const screen = await readPane(paneId, 60);
  // A prompt screen.ts reads (a menu, a y/n question): typed its way (y/n takes `y` + Enter, not arrows).
  const known = parseScreen(screen);
  if (known.kind !== 'unknown' && known.options.length === p.options.length && known.options.every((o, n) => o.label === p.options[n]!.label)) {
    const keys: string[] = [];
    for (const step of inputFor(known, { option: i })) {
      if ('text' in step) {
        await sendText(paneId, step.text);
        keys.push(step.text);
      } else {
        await sendKeys(paneId, step.keys);
        keys.push(...step.keys);
      }
    }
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
  await sendKeys(paneId, keys);
  prompts.forget(paneId);
  return { keys };
}
