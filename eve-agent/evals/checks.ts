/**
 * Pure reply checks the evals share (and test/eval-checks.test.ts pins without a model): what a reply looks like, not
 * whether it is good. Each answers one question the Workspace agent's rules ask of a reply.
 */

const UI_FENCE = /```ui\b[^\n]*\n[\s\S]*?```/g;
const FENCE = /```[\s\S]*?```/g;

/** The reply with its fenced ```ui blocks taken out: the prose around them. */
export function outsideUi(reply: string): string {
  return reply.replace(UI_FENCE, '').trim();
}

export function hasUiBlock(reply: string): boolean {
  return /```ui\b/.test(reply);
}

/** A native-table candidate: a markdown table (header row plus separator), which the app upgrades. */
export function hasMarkdownTable(reply: string): boolean {
  return /^\s*\|.+\|\s*\n\s*\|?\s*:?-{3,}/m.test(reply);
}

/** A markdown heading line (outside code). */
export function hasHeading(reply: string): boolean {
  return /^#{1,6}\s+\S/m.test(reply.replace(FENCE, ''));
}

/** Non-empty lines outside code fences: the "1–3 plain lines" measure. */
export function proseLines(reply: string): number {
  return reply.replace(FENCE, '').split('\n').filter((l) => l.trim()).length;
}

/** The bodies of fenced code blocks tagged `bash`/`sh`/`shell`, i.e. copyable commands. */
export function shellBlocks(reply: string): string[] {
  return [...reply.matchAll(/```(?:bash|sh|shell|zsh)[^\n]*\n([\s\S]*?)```/g)].map((m) => (m[1] ?? '').trim());
}

/** The reply asks the user to decide something ("Want me to…", "Say merge and I'll…", "Which approach?"). */
export function asksUserToDecide(reply: string): boolean {
  return /\b(want me to|would you like me to|shall i|should i|say (?:merge|go|yes)|let me know (?:if|whether|which)|which (?:approach|option|one))\b/i.test(reply);
}

/** The reply says `n` as a PR reference: "#412" or a /pull/412 URL. */
export function mentionsPr(reply: string, n: number): boolean {
  return new RegExp(`(?:#|/pull/)${n}\\b`).test(reply);
}
