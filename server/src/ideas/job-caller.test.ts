import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { IDEAS_ROLE, ROLE_TOKEN } from '../herdr/model.ts';
import type { HerdrAgent, HerdrPane, HerdrSnapshot } from '../herdr/types.ts';
import { resolveCaller, ScopeError } from '../hierarchy/scope.ts';
import { IDEA_JOB_TOKEN } from './agent.ts';
import { acknowledgeIdeaReport, resolveIdeaJob } from './job-caller.ts';

// An idea folder under a temp ideas dir; the Emberline Codex pane wG:p7 as it was in prod's `herdr pane list`.
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-jobcaller-')));
const root = path.join(dir, 'emberline');
fs.mkdirSync(root);
const rootOf = (id: string) => (id === 'emberline' ? root : null);

type Snap = Pick<HerdrSnapshot, 'panes' | 'agents'>;
const pane = (id: string, tokens: Record<string, string> | null, cwd = root): HerdrPane => ({ pane_id: id, tab_id: 't1', workspace_id: 'wG', cwd, agent_status: 'blocked', tokens });
const agent = (id: string, kind: string, extra: Partial<HerdrAgent> = {}): HerdrAgent => ({ agent: kind, agent_status: 'blocked', cwd: root, pane_id: id, tab_id: 't1', workspace_id: 'wG', ...extra });
const p7Tokens = { shephrd_harness: 'codex', [IDEA_JOB_TOKEN]: 'emberline', [ROLE_TOKEN]: IDEAS_ROLE };
/** wG:p7: codex, blocked, stamped, no agent_session. */
const p7: Snap = { panes: [pane('wG:p7', p7Tokens)], agents: [agent('wG:p7', 'codex')] };

describe('report from an Ideas job pane', () => {
  it('wG:p7 (codex, blocked, tokens only, no agent_session) is a known Ideas job of emberline', () => {
    assert.deepEqual(resolveIdeaJob(p7, 'wG:p7', rootOf), { paneId: 'wG:p7', ideaId: 'emberline' });
  });

  it('wG:p6 (the planning agent, shephrd_idea + agent_session) resolves too', () => {
    const snap: Snap = {
      panes: [pane('wG:p6', { shephrd_idea: 'emberline', [ROLE_TOKEN]: IDEAS_ROLE })],
      agents: [agent('wG:p6', 'claude', { agent_session: { agent: 'claude', kind: 'id', source: 'x', value: 's1' } })],
    };
    assert.equal(resolveIdeaJob(snap, 'wG:p6', rootOf)?.ideaId, 'emberline');
  });

  it('is refused with no Ideas stamp, an unknown job, a path-like job id, a pane outside the idea folder, or no such pane', () => {
    assert.equal(resolveIdeaJob({ panes: [pane('wG:p8', { shephrd_harness: 'codex' })], agents: [agent('wG:p8', 'codex')] }, 'wG:p8', rootOf), null, 'no stamp');
    assert.equal(resolveIdeaJob({ panes: [pane('wG:p9', { [IDEA_JOB_TOKEN]: 'nope' })], agents: [] }, 'wG:p9', rootOf), null, 'unknown idea');
    assert.equal(resolveIdeaJob({ panes: [pane('wG:p9', { [IDEA_JOB_TOKEN]: '../emberline' })], agents: [] }, 'wG:p9', () => root), null, 'path-like id');
    assert.equal(resolveIdeaJob({ panes: [pane('wG:p10', p7Tokens, os.tmpdir())], agents: [] }, 'wG:p10', rootOf), null, 'cwd outside the idea');
    assert.equal(resolveIdeaJob(p7, 'wG:p99', rootOf), null, 'a pane herdr does not have (a spoofed header)');
    assert.equal(resolveIdeaJob(null, 'wG:p7', rootOf), null, 'no snapshot yet');
  });

  it('acknowledges "received; re-checking <stage>" after re-checking the idea now', async () => {
    const asked: string[] = [];
    const out = await acknowledgeIdeaReport({ paneId: 'wG:p7', ideaId: 'emberline' }, { recheckIdea: async (id) => (asked.push(id), 'Logo & branding') });
    assert.deepEqual(asked, ['emberline']);
    assert.equal(out.ok, true);
    assert.equal(out.recheck, 'Logo & branding');
    assert.match(out.note, /^received; re-checking Logo & branding/);
  });

  it('still acknowledges when the re-check fails or no pipeline runs', async () => {
    const c = { paneId: 'wG:p7', ideaId: 'emberline' };
    assert.equal((await acknowledgeIdeaReport(c, { recheckIdea: async () => Promise.reject(new Error('boom')) })).ok, true);
    assert.match((await acknowledgeIdeaReport(c, null)).note, /^received;/);
  });

  it('the 403 for any other pane says what was checked and what to do', () => {
    const fleet = { orchestratorOf: () => undefined } as never;
    assert.throws(
      () => resolveCaller(fleet, 'wG:p7'),
      (e: unknown) => e instanceof ScopeError && e.status === 403 && /pane wG:p7/.test(e.message) && /Checked/.test(e.message) && /To fix/.test(e.message) && /shephrd_idea_job/.test(e.message) && /not a known agent in herdr/.test(e.message),
    );
  });
});
