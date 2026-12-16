import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actionBlocker, closeEligible, getCtaPrefs, prCtas, setCtaPrefs, type CtaFacts, type CtaPr } from './pr-ctas.ts';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const DAY = 86_400_000;

const pr = (p: Partial<CtaPr> = {}): CtaPr => ({
  number: 7,
  state: 'open',
  checks: 'passing',
  mergeable: true,
  mergeState: 'CLEAN',
  reviewDecision: null,
  base: 'main',
  updatedAt: NOW - DAY,
  ...p,
});
const facts = (f: Partial<CtaFacts> = {}): CtaFacts => ({ now: NOW, ...f });
const ids = (p: CtaPr, f?: Partial<CtaFacts>) => prCtas(p, facts(f)).map((c) => c.id);
const primary = (p: CtaPr, f?: Partial<CtaFacts>) => prCtas(p, facts(f)).find((c) => c.primary)?.id ?? null;

describe('prCtas: the state table', () => {
  const rows: [string, Partial<CtaPr>, Partial<CtaFacts>, string | null, string[]][] = [
    ['ready', {}, {}, 'merge', ['merge', 'review', 'open', 'open-github']],
    ['ready, already reviewed', { reviewDecision: 'APPROVED' }, { reviewed: true }, 'merge', ['merge', 'open', 'open-github']],
    ['merged', { state: 'merged' }, {}, 'open', ['open', 'open-github']],
    ['closed', { state: 'closed' }, {}, 'open', ['open', 'open-github']],
    ['being fixed', { mergeable: false }, { fixing: true }, null, ['open', 'open-github']],
    ['conflicts', { mergeable: false, mergeState: 'DIRTY' }, {}, 'fix-conflicts', ['fix-conflicts', 'open', 'open-github']],
    ['DIRTY with mergeable unknown', { mergeable: null, mergeState: 'DIRTY' }, {}, 'fix-conflicts', ['fix-conflicts', 'open', 'open-github']],
    ['checks failing', { checks: 'failing', mergeState: 'UNSTABLE' }, {}, 'fix-checks', ['fix-checks', 'rerun', 'open', 'open-github']],
    ['checks failing, re-run done', { checks: 'failing' }, { rerunDone: true }, 'fix-checks', ['fix-checks', 'open', 'open-github']],
    ['behind', { mergeState: 'BEHIND' }, {}, 'update-branch', ['update-branch', 'open', 'open-github']],
    ['changes requested', { reviewDecision: 'CHANGES_REQUESTED', mergeState: 'BLOCKED' }, {}, 'address-review', ['address-review', 'open', 'open-github']],
    ['review required', { reviewDecision: 'REVIEW_REQUIRED', mergeState: 'BLOCKED' }, {}, 'review', ['review', 'open', 'open-github']],
    ['review required, one running', { reviewDecision: 'REVIEW_REQUIRED' }, { reviewing: true }, 'open', ['open', 'open-github']],
    ['checks running', { checks: 'pending', mergeState: 'UNSTABLE' }, {}, 'open', ['open', 'open-github']],
    ['branch rules', { mergeState: 'BLOCKED' }, {}, 'open', ['open', 'open-github']],
    ['draft, green', { state: 'draft', mergeState: 'DRAFT' }, {}, 'mark-ready', ['mark-ready', 'open', 'open-github']],
    ['draft, running', { state: 'draft', checks: 'pending' }, {}, 'open', ['open', 'open-github']],
    ['draft, conflicts', { state: 'draft', mergeable: false }, {}, 'fix-conflicts', ['fix-conflicts', 'open', 'open-github']],
    ['draft, quiet 21d', { state: 'draft', updatedAt: NOW - 21 * DAY }, {}, 'mark-ready', ['mark-ready', 'open', 'close', 'open-github']],
    ['open, quiet 40d', { updatedAt: NOW - 40 * DAY, checks: 'pending' }, {}, 'open', ['open', 'close', 'open-github']],
  ];
  for (const [name, p, f, want, list] of rows) {
    it(name, () => {
      assert.equal(primary(pr(p), f), want);
      assert.deepEqual(ids(pr(p), f), list);
    });
  }

  it('a PR with conflicts never offers Merge, even green and approved', () => {
    const p = pr({
      mergeable: false,
      checks: 'passing',
      reviewDecision: 'APPROVED',
    });
    assert.ok(!ids(p).includes('merge'));
    assert.match(actionBlocker(p, facts(), 'merge') ?? '', /conflicts/);
  });

  it('at most one primary, always', () => {
    for (const [, p, f] of rows) assert.ok(prCtas(pr(p), facts(f)).filter((c) => c.primary).length <= 1);
  });

  it('Merge and Close ask first, naming the base and the reason', () => {
    assert.equal(prCtas(pr({ base: 'develop' }), facts()).find((c) => c.id === 'merge')?.confirm, 'Merge #7 into develop?');
    const close = prCtas(pr({ state: 'draft', updatedAt: NOW - 21 * DAY }), facts()).find((c) => c.id === 'close');
    assert.equal(close?.label, 'Close (inactive 21d)');
    assert.match(close?.confirm ?? '', /draft, inactive 21d.*branch is kept/);
  });
});

describe('closeEligible', () => {
  it('drafts after 14 days, open PRs after 30, never settled ones or unknown age', () => {
    assert.equal(closeEligible(pr({ state: 'draft', updatedAt: NOW - 13 * DAY }), NOW), null);
    assert.equal(closeEligible(pr({ state: 'draft', updatedAt: NOW - 14 * DAY }), NOW), 'draft, inactive 14d');
    assert.equal(closeEligible(pr({ updatedAt: NOW - 29 * DAY }), NOW), null);
    assert.equal(closeEligible(pr({ updatedAt: NOW - 30 * DAY }), NOW), 'inactive 30d');
    assert.equal(closeEligible(pr({ state: 'merged', updatedAt: NOW - 90 * DAY }), NOW), null);
    assert.equal(closeEligible(pr({ updatedAt: null }), NOW), null);
  });
});

describe('pins and hides', () => {
  it('a hidden button is gone; a pinned one the state forbids is greyed with the reason', () => {
    const p = pr({ checks: 'failing' });
    const out = prCtas(p, facts({ prefs: { pinned: ['merge'], hidden: ['rerun'] } }));
    assert.deepEqual(
      out.map((c) => c.id),
      ['fix-checks', 'open', 'merge', 'open-github'],
    );
    assert.match(out.find((c) => c.id === 'merge')?.disabled ?? '', /checks failing/);
  });

  it('a pinned button the state allows is not greyed and not doubled', () => {
    const out = prCtas(pr(), facts({ prefs: { pinned: ['merge', 'close'], hidden: [] } }));
    assert.equal(out.filter((c) => c.id === 'merge').length, 1);
    assert.equal(out.find((c) => c.id === 'merge')?.disabled, undefined);
    assert.ok(out.find((c) => c.id === 'close')?.disabled);
  });

  it('hiding the primary leaves no primary', () => {
    assert.equal(
      prCtas(pr(), facts({ prefs: { pinned: [], hidden: ['merge'] } })).find((c) => c.primary),
      undefined,
    );
  });

  it('saves, validates and clears', () => {
    const url = 'https://github.com/o/r/pull/99';
    assert.deepEqual(
      setCtaPrefs(url, {
        pinned: ['merge', 'merge', 'close'],
        hidden: ['close'],
      }),
      { pinned: ['merge'], hidden: ['close'] },
    );
    assert.deepEqual(getCtaPrefs(url.toUpperCase().replace('HTTPS://GITHUB.COM', 'https://github.com')), { pinned: ['merge'], hidden: ['close'] });
    assert.throws(() => setCtaPrefs(url, { pinned: ['explode'] }), /unknown button/);
    setCtaPrefs(url, { pinned: [], hidden: [] });
    assert.equal(getCtaPrefs(url), null);
  });
});

describe('actionBlocker (the route re-checks every click)', () => {
  it('allows what the state shows and refuses the rest with a plain reason', () => {
    assert.equal(actionBlocker(pr(), facts(), 'merge'), null);
    assert.equal(actionBlocker(pr({ mergeable: false }), facts(), 'fix-conflicts'), null);
    assert.match(actionBlocker(pr(), facts(), 'close') ?? '', /quiet for 14 days/);
    assert.match(actionBlocker(pr({ mergeable: false, mergeState: 'BEHIND' }), facts(), 'update-branch') ?? '', /conflicts/);
    assert.match(actionBlocker(pr({ state: 'merged' }), facts(), 'merge') ?? '', /already merged/);
    assert.match(actionBlocker(pr({ checks: 'failing' }), facts({ fixing: true }), 'fix-checks') ?? '', /under way/);
    assert.match(actionBlocker(pr({ checks: 'failing' }), facts({ rerunDone: true }), 'rerun') ?? '', /already re-run/);
  });
});
