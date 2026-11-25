import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CAPTURE_HOW, WORKER_VISUAL_PROOF, mediaWarning, visualProofBrief } from './visual-proof.ts';

test('mediaWarning: a feature/bug PR report with no media anywhere asks for it', () => {
  assert.match(mediaWarning('pr-opened', 'pr', 0, 0) ?? '', /No visual proof attached/);
  assert.match(mediaWarning('delivered', 'pr', 0, 0) ?? '', /report_to_workspace again with `media`/);
});

test('mediaWarning: media on this report or an earlier one satisfies it', () => {
  assert.equal(mediaWarning('pr-opened', 'pr', 2, 0), null);
  assert.equal(mediaWarning('pr-opened', 'pr', 0, 1), null);
});

test('mediaWarning: plan, ops and answer work, and other statuses, are exempt', () => {
  for (const o of ['plan', 'ops', 'answer'] as const) assert.equal(mediaWarning('delivered', o, 0, 0), null);
  for (const s of ['started', 'progress', 'blocked', 'done', undefined, 3]) assert.equal(mediaWarning(s, 'pr', 0, 0), null);
});

test('the briefs name every surface and stay off-screen', () => {
  for (const text of [visualProofBrief('feature'), WORKER_VISUAL_PROOF]) {
    assert.match(text, /off-screen|render/);
    assert.match(text, /\/tmp\/shephrd-sim\.lock/);
    assert.match(text, /\/browse/);
    assert.match(text, /terminal capture/);
  }
  assert.match(CAPTURE_HOW, /never an on-screen window/);
  assert.match(visualProofBrief('bug'), /before \(the bug\) and an after/);
  assert.match(visualProofBrief('feature'), /Workers/);
});

test('the SessionStart hook greets a Worker with the same rule', async () => {
  const fs = await import('node:fs');
  const hook = fs.readFileSync(new URL('../../../plugins/claude-code/hooks/session-start.mjs', import.meta.url), 'utf8');
  assert.ok(hook.includes(JSON.stringify(WORKER_VISUAL_PROOF).slice(1, -1).replace(/\\"/g, '"')), 'session-start.mjs worker line drifted from WORKER_VISUAL_PROOF');
});
