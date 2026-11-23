// Splits an agent message's text into `RichSegment`s on fenced ```ui blocks (info string exactly `ui`, optional
// trailing spaces). Each block's JSON is parsed and validated (validate.ts); the text between blocks stays markdown.
// Fences inside other fenced code blocks (``` or ~~~) are left alone, so a message can show a ```ui example.
import type { RichSegment } from '@shephrd/shared';
import { upgradeSegments } from './upgrade.ts';
import { LIMITS, validateBlock } from './validate.ts';

/** An opening ```ui fence: up to 3 spaces, 3+ backticks, `ui`, optional trailing whitespace. */
const UI_OPEN = /^ {0,3}(`{3,})ui[ \t]*$/;
/** Any other opening fence. */
const OTHER_OPEN = /^ {0,3}(`{3,}|~{3,})/;

function closes(line: string, fence: string): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1]![0] === fence[0] && m[1]!.length >= fence.length;
}

/** Drops leading and trailing blank lines (not other whitespace: indentation can matter in markdown). */
function trimBlankLines(s: string): string {
  return s.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}

function block(body: string): RichSegment {
  if (Buffer.byteLength(body, 'utf8') > LIMITS.blockBytes) {
    return { kind: 'invalid', text: body, error: `the block is larger than ${LIMITS.blockBytes / 1024} KB` };
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return { kind: 'invalid', text: body, error: `invalid JSON: ${(e as Error).message}` };
  }
  const result = validateBlock(json);
  if ('error' in result) return { kind: 'invalid', text: body, error: result.error };
  return { kind: 'ui', nodes: result.nodes, source: 'block' };
}

/**
 * The seam for markdown auto-upgrade (RUI-3): turns recognizable markdown (tables, status lists) inside `markdown`
 * segments into `ui` segments with `source: 'auto'`. Runs on every message, including ones with no ```ui block.
 * GFM tables and Before/After table pairs are upgraded (upgrade.ts); everything else stays markdown.
 */
export function upgradeMarkdown(segments: RichSegment[]): RichSegment[] {
  return upgradeSegments(segments);
}

/**
 * `text` as ordered segments, or `undefined` when it has nothing rich (so `ChatMessage.rich` stays absent).
 * An unterminated ```ui block at the end is `pending` while `streaming` (the message is still arriving), else
 * `invalid`.
 */
export function parseRich(text: string, opts: { streaming?: boolean } = {}): RichSegment[] | undefined {
  const lines = text.split(/\r?\n/);
  const segments: RichSegment[] = [];
  let prose: string[] = [];
  let ui: { fence: string; body: string[] } | undefined;
  let other: string | undefined;

  const flushProse = () => {
    const md = trimBlankLines(prose.join('\n'));
    if (md.trim() !== '') segments.push({ kind: 'markdown', text: md });
    prose = [];
  };

  for (const line of lines) {
    if (ui) {
      if (closes(line, ui.fence)) {
        segments.push(block(ui.body.join('\n')));
        ui = undefined;
      } else {
        ui.body.push(line);
      }
      continue;
    }
    if (other) {
      if (closes(line, other)) other = undefined;
      prose.push(line);
      continue;
    }
    const open = UI_OPEN.exec(line);
    if (open) {
      flushProse();
      ui = { fence: open[1]!, body: [] };
      continue;
    }
    const fence = OTHER_OPEN.exec(line);
    if (fence) other = fence[1]!;
    prose.push(line);
  }

  if (ui) {
    const body = ui.body.join('\n');
    segments.push(
      opts.streaming ? { kind: 'pending', text: body } : { kind: 'invalid', text: body, error: 'unterminated ```ui block' },
    );
  }
  flushProse();

  const out = upgradeMarkdown(segments);
  return out.some((s) => s.kind !== 'markdown') ? out : undefined;
}
