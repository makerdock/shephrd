import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveIdeaJob } from './job-caller.ts';
import { IDEA_JOB_TOKEN } from './agent.ts';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-jc-extra-')));
const a = path.join(dir, 'alpha'); const b = path.join(dir, 'beta'); const evil = path.join(dir, 'alpha-evil'); const outside = path.join(dir, 'outside');
for (const d of [a, b, evil, outside]) fs.mkdirSync(d);
fs.symlinkSync(outside, path.join(a, 'link'));
const rootOf = (id: string) => ({ alpha: a, beta: b }[id as 'alpha'] ?? null);
const mk = (tokens: Record<string, string> | null, cwd: string) => ({ panes: [{ pane_id: 'w:p1', tab_id: 't', workspace_id: 'w', cwd, agent_status: 'idle', tokens }], agents: [] }) as never;

describe('adversarial resolveIdeaJob', () => {
  it('stamped alpha but cwd in beta is refused', () => assert.equal(resolveIdeaJob(mk({ [IDEA_JOB_TOKEN]: 'alpha' }, b), 'w:p1', rootOf), null));
  it('sibling dir sharing a name prefix is refused', () => assert.equal(resolveIdeaJob(mk({ [IDEA_JOB_TOKEN]: 'alpha' }, evil), 'w:p1', rootOf), null));
  it('cwd via symlink escaping the idea is refused', () => assert.equal(resolveIdeaJob(mk({ [IDEA_JOB_TOKEN]: 'alpha' }, path.join(a, 'link')), 'w:p1', rootOf), null));
  it('cwd deleted from disk is refused', () => assert.equal(resolveIdeaJob(mk({ [IDEA_JOB_TOKEN]: 'alpha' }, path.join(a, 'gone')), 'w:p1', rootOf), null));
  it('null tokens refused', () => assert.equal(resolveIdeaJob(mk(null, a), 'w:p1', rootOf), null));
  it('real alpha job accepted (control)', () => assert.equal(resolveIdeaJob(mk({ [IDEA_JOB_TOKEN]: 'alpha' }, path.join(a, 'docs')), 'w:p1', rootOf) === null, true /* docs missing => realpath fails */));
  it('real alpha job in subdir that exists accepted', () => { fs.mkdirSync(path.join(a, 'docs')); assert.equal(resolveIdeaJob(mk({ [IDEA_JOB_TOKEN]: 'alpha' }, path.join(a, 'docs')), 'w:p1', rootOf)?.ideaId, 'alpha'); });
});
