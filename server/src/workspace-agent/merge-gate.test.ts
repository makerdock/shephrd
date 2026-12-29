import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionItem, AttentionPr } from '@shephrd/shared';
import { raiseInfra, clearInfra } from './actions-infra.ts';
import { fixPrompt, friendlyMergeError, gateMerge, mergeBlocker, mergeChoice, mergeDetail, pickCardPr, prRefUrls, settled } from './merge-gate.ts';

const pr = (p: Partial<AttentionPr> = {}): AttentionPr => ({
  url: 'https://github.com/o/r/pull/12',
  number: 12,
  repo: 'o/r',
  title: 'Add merge',
  additions: 1,
  deletions: 1,
  author: 'a',
  state: 'open',
  checks: 'passing',
  reviewDecision: null,
  mergeable: true,
  ...p,
});

const card = (p: AttentionPr | null, actions: AttentionItem['actions']): AttentionItem => ({
  id: 'x',
  workspaceId: 'w1',
  kind: 'approval',
  title: 't',
  summary: '',
  at: 0,
  orchestratorId: null,
  paneId: null,
  requestId: null,
  pr: p,
  options: [],
  actions,
});

describe('merge gate', () => {
  it('offers Merge only for an open, non-draft PR without conflicts or failing checks', () => {
    assert.equal(mergeBlocker(pr()), null);
    assert.equal(mergeBlocker(pr({ checks: null })), null, 'no checks');
    assert.equal(mergeBlocker(pr({ checks: 'pending' })), null, 'pending: gh decides, the card shows its error');
    assert.equal(mergeBlocker(pr({ mergeable: null })), null, 'GitHub still working it out');
    assert.equal(mergeBlocker(pr({ state: 'draft' })), 'draft');
    assert.equal(mergeBlocker(pr({ mergeable: false })), 'conflicts');
    assert.equal(mergeBlocker(pr({ checks: 'failing' })), 'checks failing');
    assert.equal(mergeBlocker(pr({ state: 'merged' })), 'merged');
    assert.equal(mergeBlocker(pr({ state: 'closed' })), 'closed');
    assert.equal(mergeBlocker(pr({ state: 'draft', mergeable: false })), 'draft', 'draft first');
  });

  it('adds merge to a card with a mergeable PR and takes it off one that is blocked', () => {
    const ok = gateMerge(card(pr(), ['answer', 'dismiss']));
    assert.deepEqual(ok.actions, ['merge', 'answer', 'dismiss']);
    assert.equal(ok.mergeBlocker, null);
    const blocked = gateMerge(card(pr({ checks: 'failing' }), ['merge', 'open', 'dismiss']));
    assert.deepEqual(blocked.actions, ['open', 'dismiss']);
    assert.equal(blocked.mergeBlocker, 'checks failing');
    assert.deepEqual(gateMerge(card(pr(), ['merge', 'open'])).actions, ['merge', 'open'], 'no duplicate');
    const none = gateMerge(card(null, ['answer']));
    assert.deepEqual(none.actions, ['answer']);
    assert.equal('mergeBlocker' in none, false, 'a card without a PR is left alone');
  });

  it("reads a chat card's PR refs: GitHub PR URLs only, once each", () => {
    assert.deepEqual(
      prRefUrls([
        { kind: 'session', label: 's', id: 't1' },
        { kind: 'pr', label: '#12', url: 'https://github.com/o/r/pull/12' },
        { kind: 'link', label: 'l', url: 'https://github.com/o/r/pull/13' },
        { kind: 'pr', label: 'bad', url: 'https://evil.example/o/r/pull/1' },
        { kind: 'pr', label: '#12 again', url: 'https://github.com/o/r/pull/12' },
        { kind: 'pr', label: '#14', url: 'https://github.com/o/r/pull/14' },
      ]),
      ['https://github.com/o/r/pull/12', 'https://github.com/o/r/pull/14'],
    );
    assert.deepEqual(prRefUrls(undefined), []);
  });

  it('puts the first open PR on the card, else the first one', () => {
    const merged = pr({ url: 'u1', state: 'merged' });
    const open = pr({ url: 'u2' });
    assert.equal(pickCardPr([merged, open])?.url, 'u2');
    assert.equal(pickCardPr([merged])?.url, 'u1');
    assert.equal(pickCardPr([]), null);
  });

  it("answers a decision merged from its card with the choice that says merge, else 'reply'", () => {
    assert.equal(mergeChoice([{ key: 'wait', label: 'Not yet' }, { key: 'ship', label: 'Merge it' }]), 'ship');
    assert.equal(mergeChoice([{ key: 'merge', label: 'Go' }]), 'merge');
    assert.equal(mergeChoice([{ key: 'emerge', label: 'Re-emerged' }]), 'reply', 'whole words only');
    assert.equal(mergeChoice([]), 'reply');
    assert.equal(mergeChoice(undefined), 'reply');
  });

  it("counts GitHub's DIRTY merge state as conflicts even before `mergeable` is known", () => {
    assert.equal(mergeBlocker(pr({ mergeable: null, mergeState: 'DIRTY' })), 'conflicts');
    assert.equal(mergeBlocker(pr({ mergeable: null, mergeState: 'BLOCKED' })), null, 'branch rules: gh decides');
  });

  it('gives a merged or closed card Dismiss, and never Merge', () => {
    const merged = gateMerge(card(pr({ state: 'merged' }), ['merge', 'open']));
    assert.equal(merged.mergeBlocker, 'merged');
    assert.deepEqual(merged.actions, ['open', 'dismiss']);
    assert.deepEqual(gateMerge(card(pr({ state: 'closed' }), ['open', 'dismiss'])).actions, ['open', 'dismiss'], 'not twice');
    assert.equal(gateMerge(card(pr({ mergeable: false }), ['open'])).actions.includes('dismiss'), false, 'an open PR keeps what it had');
    assert.equal(settled(pr({ state: 'merged' })), true);
    assert.equal(settled(pr({ state: 'draft' })), false);
    assert.equal(settled(null), false);
  });

  it('says why a merge failed in one plain line, never with raw gh output', () => {
    const raw = 'Command failed: gh pr merge https://github.com/o/r/pull/84 --squash\nX Pull request o/r#84 is not mergeable: the merge commit cannot be cleanly created.';
    assert.equal(friendlyMergeError(pr({ mergeable: false }), raw), "Can't merge: it conflicts with main.");
    assert.equal(friendlyMergeError(pr({ mergeable: null, base: 'develop' }), raw), "Can't merge: it conflicts with develop.", 'from what gh said when GitHub has not decided yet');
    assert.equal(friendlyMergeError(pr({ state: 'merged' }), raw), 'Already merged.');
    assert.equal(friendlyMergeError(pr({ state: 'closed' }), ''), "Can't merge: the PR was closed.");
    assert.equal(friendlyMergeError(pr({ state: 'draft' }), ''), "Can't merge: it's still a draft.");
    assert.equal(friendlyMergeError(pr({ checks: 'failing' }), ''), "Can't merge: checks are failing.");
    assert.equal(friendlyMergeError(pr({ mergeState: 'BEHIND' }), ''), "Can't merge: it's behind main and needs updating first.");
    assert.equal(friendlyMergeError(pr({ mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }), ''), "Can't merge: it needs an approving review.");
    assert.equal(friendlyMergeError(pr({ checks: 'pending' }), 'Required status check "ci" is expected.'), "Can't merge yet: checks are still running.");
    assert.equal(friendlyMergeError(null, 'gh: connect ETIMEDOUT'), "Couldn't reach GitHub. Try again.");
    assert.equal(friendlyMergeError(null, ''), "Couldn't read the PR from GitHub.");
    for (const line of [friendlyMergeError(pr(), raw), friendlyMergeError(pr(), 'weird failure')]) {
      assert.ok(!/gh pr merge|Command failed|https:/.test(line), line);
    }
  });

  it("keeps gh's words for Details, without the command line", () => {
    assert.equal(mergeDetail('Command failed: gh pr merge https://github.com/o/r/pull/84 --squash\nX not mergeable'), 'X not mergeable');
    assert.equal(mergeDetail('plain'), 'plain');
    assert.equal(mergeDetail('   '), null);
  });

  it('asks the Session to bring the base in and report when mergeable, naming the PR', () => {
    const p = pr({ url: 'https://github.com/o/r/pull/84', base: 'main' });
    const c = fixPrompt('conflicts', p);
    assert.match(c, /origin\/main/);
    assert.match(c, /MERGEABLE/);
    assert.ok(c.includes(p.url));
    assert.ok(fixPrompt('checks', p).includes(p.url));
    assert.match(fixPrompt('checks', p), /failing checks/);
  });
});

describe('merge gate: infra hint', () => {
  it('flags failing checks as mergeInfra only while the owner has an Actions infra row', () => {
    clearInfra('o');
    assert.equal(gateMerge(card(pr({ checks: 'failing' }), ['open'])).mergeInfra, undefined);
    raiseInfra('o', 'billing', 'not started', 'https://github.com/o/r/pull/12');
    try {
      const c = gateMerge(card(pr({ checks: 'failing' }), ['open']));
      assert.equal(c.mergeInfra, true);
      assert.equal(c.mergeBlocker, 'checks failing');
      assert.ok(!c.actions.includes('merge'), 'still blocked: Merge anyway is a separate, confirmed ask');
      assert.equal(gateMerge(card(pr({ checks: 'failing', mergeable: false }), ['open'])).mergeInfra, undefined, 'conflicts are not infra');
      assert.equal(gateMerge(card(pr(), ['open'])).mergeInfra, undefined, 'green needs no override');
    } finally {
      clearInfra('o');
    }
  });
});
