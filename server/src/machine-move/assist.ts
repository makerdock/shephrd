import fs from 'node:fs';
import path from 'node:path';

/**
 * How the agent fallback is launched so that it can't sign in, push or answer anything: Claude Code in restricted mode
 * with its tools and commands named. `dontAsk` refuses whatever isn't listed instead of asking, so no approval is ever
 * waiting. It sees no MCP server (no Shephrd tool, no connector) and none of the user's, the project's or local settings.
 *
 * Enforced by the harness: no push or fetch, no `gh`, no network or other shell command, no MCP tool, no approval.
 * Only instructed (jobs.ts `assistBrief`): not deleting work with the git commands it does have, and staying in the repo
 * (file tools are confined to it in restricted mode; a git command's own arguments are not).
 */

/** Local git only: nothing here reaches a remote, edits config or runs a command it is given. */
const GIT = ['status', 'log', 'show', 'diff', 'branch', 'show-ref', 'for-each-ref', 'rev-parse', 'rev-list', 'cat-file', 'ls-files', 'ls-tree', 'reflog', 'stash', 'restore', 'checkout', 'switch', 'worktree', 'update-ref', 'fsck', 'check-ref-format', 'merge-base', 'write-tree', 'read-tree', 'add', 'update-index'];
export const ASSIST_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep'];

export const assistPermissions = () => ({
  permissions: {
    defaultMode: 'dontAsk',
    allow: ['Read', 'Edit', 'Write', 'Glob', 'Grep', ...GIT.flatMap((c) => [`Bash(git ${c})`, `Bash(git ${c} *)`])],
    deny: ['WebFetch', 'WebSearch', 'Bash(git push *)', 'Bash(git fetch *)', 'Bash(git pull *)', 'Bash(git remote *)', 'Bash(git config *)', 'Bash(gh *)', 'Bash(ssh *)', 'Bash(curl *)'],
  },
});

/** The launch arguments, with the settings file written to `dir`, which also holds the brief. The first message goes after them. */
export function assistArgs(dir: string): string[] {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(assistPermissions(), null, 2) + '\n', { mode: 0o600 });
  return ['--restricted', '--strict-mcp-config', `--add-dir=${dir}`, `--tools=${ASSIST_TOOLS.join(',')}`, '--settings', file, '--permission-mode', 'dontAsk'];
}
