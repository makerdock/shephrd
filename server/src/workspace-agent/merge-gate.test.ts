import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionItem, AttentionPr } from '@shephrd/shared';
import { gateMerge, mergeBlocker, mergeChoice, pickCardPr, prRefUrls } from './merge-gate.ts';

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
});
