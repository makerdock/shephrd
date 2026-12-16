import type { AttentionPr, PrCta, PrCtaId, PrCtaPrefs } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { readyBlocker, settled } from './merge-gate.ts';

/**
 * The buttons a PR row offers in place (the Pull requests list: `SessionPr.ctas`, `RepoPr.ctas`), pure. The PR's state
 * picks them (the table below), then your per-PR pins and hides (`pr_cta_prefs`) apply. The action route
 * (`pr-actions.ts`) asks `actionBlocker` with the PR read again, so a button is only ever run when the state allows it
 * now, whatever the app showed. Nothing here merges or closes on its own: Merge is only ever your click.
 *
 * The table, first match wins (Open on GitHub is always last; Close joins when `closeEligible`):
 *
 * | state                                   | primary        | others                         |
 * |-----------------------------------------|----------------|--------------------------------|
 * | merged / closed                         | Open           |                                |
 * | something is being fixed (`fixing`)     | (none)         | Open                           |
 * | draft                                   | Fix conflicts / Fix checks / Mark ready (green, clean) / Open | Open |
 * | conflicts (mergeable false or DIRTY)    | Fix conflicts  | Open                           |
 * | checks failing                          | Fix checks     | Re-run (once per head), Open   |
 * | behind its base                         | Update branch  | Open                           |
 * | changes requested                       | Address review | Open                           |
 * | review required                         | Review         | Open                           |
 * | checks running / branch rules           | Open           |                                |
 * | ready (`readyBlocker` null)             | Merge          | Review (if not reviewed), Open |
 *
 * A PR with conflicts is never "ready": it never offers Merge, even with green checks and an approval.
 */

/** The PR facts the table reads: an `AttentionPr`, a `SessionPr` or a `RepoPr` all fit. */
export interface CtaPr {
  number: number | null;
  state: AttentionPr['state'];
  checks: AttentionPr['checks'];
  mergeable?: boolean | null;
  mergeState?: string | null;
  reviewDecision?: string | null;
  base?: string | null;
  updatedAt?: number | null;
}

export interface CtaFacts {
  now: number;
  /** A fix (recovery) is under way for it: nothing to press but Open. */
  fixing?: boolean;
  /** Its failing checks were already re-run for this head commit. */
  rerunDone?: boolean;
  /** A review was asked for and is still running. */
  reviewing?: boolean;
  /** It already has a review on GitHub (approved, or any review). */
  reviewed?: boolean;
  prefs?: PrCtaPrefs | null;
}

const DAY = 86_400_000;
/** A draft with no activity this long can be closed from its row. */
export const DRAFT_STALE_DAYS = 14;
/** Any open PR with no activity this long can be closed from its row. */
export const OPEN_STALE_DAYS = 30;

export const ALL_CTAS: readonly PrCtaId[] = [
  'merge',
  'open',
  'review',
  'fix-checks',
  'fix-conflicts',
  'address-review',
  'update-branch',
  'rerun',
  'mark-ready',
  'close',
  'open-github',
];
/** The app's own buttons: the server never runs them. */
export const CLIENT_CTAS: readonly PrCtaId[] = ['open', 'open-github'];

const LABEL: Record<PrCtaId, string> = {
  merge: 'Merge',
  open: 'Open',
  review: 'Review',
  'fix-checks': 'Fix checks',
  'fix-conflicts': 'Fix conflicts',
  'address-review': 'Address review',
  'update-branch': 'Update branch',
  rerun: 'Re-run checks',
  'mark-ready': 'Mark ready',
  close: 'Close',
  'open-github': 'Open on GitHub',
};

/** Whole days since the PR last moved on GitHub; null when unknown. */
export function inactiveDays(pr: Pick<CtaPr, 'updatedAt'>, now: number): number | null {
  if (!pr.updatedAt) return null;
  return Math.max(0, Math.floor((now - pr.updatedAt) / DAY));
}

/** Why the PR may be closed from its row ("draft, inactive 21d"), or null when it may not: only old drafts and long-quiet PRs. */
export function closeEligible(pr: CtaPr, now: number): string | null {
  const days = inactiveDays(pr, now);
  if (days === null) return null;
  if (pr.state === 'draft' && days >= DRAFT_STALE_DAYS) return `draft, inactive ${days}d`;
  if (pr.state === 'open' && days >= OPEN_STALE_DAYS) return `inactive ${days}d`;
  return null;
}

export const conflicted = (pr: CtaPr): boolean => pr.mergeable === false || pr.mergeState === 'DIRTY';

const ref = (pr: CtaPr) => (pr.number ? `#${pr.number}` : 'this PR');

function cta(id: PrCtaId, pr: CtaPr, now: number, primary = false): PrCta {
  const out: PrCta = { id, label: LABEL[id] };
  if (primary) out.primary = true;
  if (id === 'merge') out.confirm = `Merge ${ref(pr)} into ${pr.base || 'main'}?`;
  if (id === 'close') {
    const why = closeEligible(pr, now);
    if (why) out.label = `Close (${why.replace(/^draft, /, '')})`;
    out.confirm = `Close ${ref(pr)}${why ? ` (${why})` : ''}? Its branch is kept, and it can be reopened on GitHub.`;
  }
  return out;
}

/** The state's own buttons, before your pins and hides. */
function defaults(pr: CtaPr, f: CtaFacts): PrCta[] {
  const now = f.now;
  const c = (id: PrCtaId, primary = false) => cta(id, pr, now, primary);
  if (settled(pr as AttentionPr)) return [c('open', true)];
  if (f.fixing) return [c('open')];
  const out: PrCta[] = [];
  if (pr.state === 'draft') {
    if (conflicted(pr)) out.push(c('fix-conflicts', true));
    else if (pr.checks === 'failing') out.push(c('fix-checks', true));
    else if (pr.checks !== 'pending') out.push(c('mark-ready', true));
    out.push(c('open', !out.length));
  } else if (conflicted(pr)) {
    out.push(c('fix-conflicts', true), c('open'));
  } else if (pr.checks === 'failing') {
    out.push(c('fix-checks', true));
    if (!f.rerunDone) out.push(c('rerun'));
    out.push(c('open'));
  } else if (pr.mergeState === 'BEHIND') {
    out.push(c('update-branch', true), c('open'));
  } else if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    out.push(c('address-review', true), c('open'));
  } else if (pr.reviewDecision === 'REVIEW_REQUIRED') {
    out.push(f.reviewing ? c('open', true) : c('review', true));
    if (!f.reviewing) out.push(c('open'));
  } else if (readyBlocker(pr as AttentionPr) === null) {
    out.push(c('merge', true));
    if (!f.reviewed && !f.reviewing) out.push(c('review'));
    out.push(c('open'));
  } else {
    // Checks running, branch rules: time or GitHub will clear it.
    out.push(c('open', true));
  }
  if (closeEligible(pr, now)) out.push(c('close'));
  return out;
}

/** Why a button can't run on this PR now (for a pinned one, and the action route's refusal); null when it can. */
export function actionBlocker(pr: CtaPr, f: CtaFacts, id: PrCtaId): string | null {
  if (id === 'open' || id === 'open-github') return null;
  if (defaults(pr, f).some((x) => x.id === id)) return null;
  if (settled(pr as AttentionPr)) return `${ref(pr)} is already ${pr.state}.`;
  if (f.fixing) return `A fix for ${ref(pr)} is under way.`;
  switch (id) {
    case 'merge': {
      const why = readyBlocker(pr as AttentionPr);
      return why ? `It can't be merged yet: ${why}.` : `It can't be merged from here now.`;
    }
    case 'close':
      return `Only a draft quiet for ${DRAFT_STALE_DAYS} days, or a PR quiet for ${OPEN_STALE_DAYS} days, can be closed here.`;
    case 'fix-conflicts':
      return 'It has no conflicts.';
    case 'fix-checks':
      return pr.checks === 'failing' ? 'Fix the conflicts first.' : 'Its checks aren’t failing.';
    case 'rerun':
      return pr.checks === 'failing' ? 'Its checks were already re-run for this commit.' : 'Its checks aren’t failing.';
    case 'update-branch':
      return conflicted(pr) ? 'It conflicts with its base: fix the conflicts instead.' : 'It isn’t behind its base.';
    case 'address-review':
      return 'No changes were requested.';
    case 'mark-ready':
      return pr.state === 'draft' ? 'Its checks must pass and it must have no conflicts first.' : 'It isn’t a draft.';
    case 'review':
      return f.reviewing ? 'A review is already running.' : 'It already has a review.';
  }
  return 'Not available now.';
}

/** The row's buttons: the state's defaults, minus the ones you hid, plus the ones you pinned (greyed with the reason when the state forbids them). */
export function prCtas(pr: CtaPr, f: CtaFacts): PrCta[] {
  const hidden = new Set(f.prefs?.hidden ?? []);
  const base = defaults(pr, f);
  const out = base.filter((x) => !hidden.has(x.id));
  for (const id of f.prefs?.pinned ?? []) {
    if (hidden.has(id) || out.some((x) => x.id === id) || !ALL_CTAS.includes(id)) continue;
    const extra = cta(id, pr, f.now);
    const why = actionBlocker(pr, f, id);
    if (why) extra.disabled = why;
    out.push(extra);
  }
  // Open on GitHub stays last, unless you hid it.
  if (!hidden.has('open-github')) out.push(cta('open-github', pr, f.now));
  return out;
}

// ---- Per-PR pins and hides ----------------------------------------------------------------------

db.exec(`CREATE TABLE IF NOT EXISTS pr_cta_prefs (pr_url TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)`);

const key = (url: string) => url.toLowerCase();

export function getCtaPrefs(url: string): PrCtaPrefs | null {
  const row = db.prepare(`SELECT json FROM pr_cta_prefs WHERE pr_url = ?`).get(key(url)) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as PrCtaPrefs) : null;
}

/** Every saved pref, by lower-cased URL (one read for a whole list). */
export function allCtaPrefs(): Map<string, PrCtaPrefs> {
  const rows = db.prepare(`SELECT pr_url, json FROM pr_cta_prefs`).all() as {
    pr_url: string;
    json: string;
  }[];
  return new Map(rows.map((r) => [r.pr_url, JSON.parse(r.json) as PrCtaPrefs]));
}

export const prefsFor = (all: Map<string, PrCtaPrefs>, url: string) => all.get(key(url)) ?? null;

/** Validate and save; empty lists delete the row (back to the state's defaults). Throws on an unknown id. */
export function setCtaPrefs(url: string, input: unknown, now = Date.now()): PrCtaPrefs {
  const o = (input ?? {}) as { pinned?: unknown; hidden?: unknown };
  const list = (v: unknown, what: string): PrCtaId[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw new Error(`${what} must be a list of button ids`);
    const bad = v.filter((x) => typeof x !== 'string' || !ALL_CTAS.includes(x as PrCtaId));
    if (bad.length) throw new Error(`unknown button ${JSON.stringify(bad[0])} in ${what} (known: ${ALL_CTAS.join(', ')})`);
    return [...new Set(v as PrCtaId[])];
  };
  const hidden = list(o.hidden, 'hidden');
  const pinned = list(o.pinned, 'pinned').filter((id) => !hidden.includes(id));
  const prefs: PrCtaPrefs = { pinned, hidden };
  if (!pinned.length && !hidden.length) db.prepare(`DELETE FROM pr_cta_prefs WHERE pr_url = ?`).run(key(url));
  else db.prepare(`INSERT OR REPLACE INTO pr_cta_prefs (pr_url, json, updated_at) VALUES (?, ?, ?)`).run(key(url), JSON.stringify(prefs), now);
  return prefs;
}

// ---- What was already done for a PR (the row's Re-run and Review buttons) -------------------------

db.exec(
  `CREATE TABLE IF NOT EXISTS pr_cta_marks (pr_url TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (pr_url, kind))`,
);

/** How long an asked-for review counts as running (its Session posts it, or the ask is stale). */
export const REVIEW_RUNNING_MS = 2 * 3600_000;

const mark = (url: string, kind: string, value: string, at: number) =>
  db.prepare(`INSERT OR REPLACE INTO pr_cta_marks (pr_url, kind, value, at) VALUES (?, ?, ?, ?)`).run(key(url), kind, value, at);
const marked = (url: string, kind: string) =>
  db.prepare(`SELECT value, at FROM pr_cta_marks WHERE pr_url = ? AND kind = ?`).get(key(url), kind) as { value: string; at: number } | undefined;

/** The failing checks of this head commit were re-run (once per head). */
export const markRerun = (url: string, headSha: string, now = Date.now()) => mark(url, 'rerun', headSha, now);
export const rerunDone = (url: string, headSha: string | null | undefined): boolean => !!headSha && marked(url, 'rerun')?.value === headSha;

/** A review was asked for (one at a time per PR, until it lands or `REVIEW_RUNNING_MS` passes). */
export const markReviewing = (url: string, now = Date.now()) => mark(url, 'review', 'asked', now);
export const isReviewing = (url: string, now = Date.now()): boolean => {
  const m = marked(url, 'review');
  return !!m && now - m.at < REVIEW_RUNNING_MS;
};
