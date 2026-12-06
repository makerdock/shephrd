import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mainCheckout, workspaceName } from './model.ts';
import { repoFolder } from '../workspace-agent/sessions.ts';
import type { HerdrWorkspace } from './types.ts';

// Closing the primary checkout's tab renamed the "shephrd" Workspace to a Session's worktree folder: herdr's label
// follows a pane's folder, and the name, the root and new Sessions' worktree folders all followed it.

const MAIN = '/Users/me/code/shephrd';
const WT = '/Users/me/.shephrd/worktrees/shephrd/fix-fix-mac-app-ui-lag-a523';
const ws = (label: string, checkout: string, linked: boolean): Pick<HerdrWorkspace, 'workspace_id' | 'label' | 'worktree'> => ({
  workspace_id: 'w13P',
  label,
  worktree: { repo_key: `${MAIN}/.git`, repo_name: path.basename(checkout), repo_root: checkout, checkout_path: checkout, is_linked_worktree: linked },
});

test('a Workspace seen only through a Session worktree keeps its repo name and main checkout', () => {
  const w = ws('fix-fix-mac-app-ui-lag-a523', WT, true);
  assert.equal(workspaceName(w, [WT]), 'shephrd');
  assert.equal(mainCheckout(w), MAIN);
});

test('herdr labels after a pane folder lose to the repo name; a label you chose wins', () => {
  assert.equal(workspaceName(ws('feat-mcp-agent-feedback-tool-slack-2102', MAIN, false), [MAIN, '/x/feat-mcp-agent-feedback-tool-slack-2102']), 'shephrd');
  assert.equal(workspaceName(ws('Shephrd app', MAIN, false), [MAIN, WT]), 'Shephrd app');
  assert.equal(workspaceName({ workspace_id: 'w1', label: 'Orbit', worktree: null }, ['/x/orbit']), 'Orbit');
});

test('a Session worktree folder is named after the repo, from the primary checkout and from a linked worktree', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-name-')));
  const main = path.join(dir, 'myrepo');
  const linked = path.join(dir, 'fix-some-branch');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: main, stdio: 'ignore' });
  fs.mkdirSync(main);
  git('init', '-q');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '-q', '-b', 'fix/some-branch', linked);
  assert.equal(await repoFolder(main, 'fallback'), 'myrepo');
  assert.equal(await repoFolder(linked, 'fallback'), 'myrepo');
  assert.equal(await repoFolder(path.join(dir, 'nope'), 'fallback'), 'fallback');
});
