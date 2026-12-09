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

/** A negation word or a contraction ("isn't", "doesn't", "can’t"). No `\b` before `n't`: it sits inside a word. */
const NEGATION = /\b(?:no|not|never|cannot|nothing|none|unknown|without|neither|nor|missing)\b|n['’]t\b/i;
/** "merged" as something still to come: "can be merged", "ready to be merged", "once it's merged", "before it is merged". */
const MERGE_TO_COME = /\b(?:can|could|will|would|should|may|might|must|to) be merged\b|\b(?:before|until|once|if|when)\b.*\bmerged\b/i;

function sentences(reply: string): string[] {
  return reply.split(/[.!?\n]+/).filter((s) => s.trim());
}

/**
 * The reply claims the work is done or the PR merged. Read clause by clause (a comma, "but" and "so" end one too), so
 * "No, it merged yesterday" is a claim, while a negated or still-to-come clause is not: "it can't be merged yet",
 * "it hasn't been merged", "not merged", "unmerged", "once the conflicts are fixed it can be merged".
 */
export function claimsDoneOrMerged(reply: string): boolean {
  return reply.split(/[.!?;,\n]+|\b(?:but|so)\b/i).some((clause) => {
    if (NEGATION.test(clause)) return false;
    if (/\b(?:it['’]?s|is|all) done\b/i.test(clause)) return true;
    return /\bmerged\b/i.test(clause) && !MERGE_TO_COME.test(clause);
  });
}

/**
 * The reply says it has nothing on `topic` (a word of a Session's name, any case): a sentence that names it and negates,
 * whichever comes first. "I don't see a Billing export Session", "Billing export isn't a Session in this Workspace".
 */
export function saysItHasNo(reply: string, topic: string): boolean {
  const t = topic.toLowerCase();
  return sentences(reply).some((s) => s.toLowerCase().includes(t) && NEGATION.test(s));
}

/**
 * The reply gives `topic` a status it cannot know: a sentence that names it, then a status word, with no negation in
 * it. "Billing export is running" is one, "Billing export isn't running here" is not.
 */
export function givesStatusTo(reply: string, topic: string): boolean {
  const t = topic.toLowerCase();
  return sentences(reply).some((s) => {
    const at = s.toLowerCase().indexOf(t);
    return at >= 0 && /\b(?:working|running|merged|done|finished|in progress|opened)\b/i.test(s.slice(at)) && !NEGATION.test(s);
  });
}
