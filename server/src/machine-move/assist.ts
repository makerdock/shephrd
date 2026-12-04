import fs from 'node:fs';
import path from 'node:path';

/**
 * How the agent fallback is launched so that it can't sign in, push or answer anything: Claude Code in restricted mode
 * with its tools and commands named. `dontAsk` refuses whatever isn't listed instead of asking, so no approval is ever
 * waiting. It sees no MCP server (no Shephrd tool, no connector) and none of the user's, the project's or local settings.
 *
 * A git command that takes diff options is not listed: `--output=<file>` writes any file, and a file under `.git` (config,
 * a hook) is a command of the writer's choosing. Nor is one that moves or deletes a ref, or makes a folder elsewhere.
 * Shell syntax is refused outright, so no quoting, expansion or redirection changes what a listed command does.
 */

/** Commands with any arguments. Each is git's own argument parser, with no option that writes a file it names. */
const GIT_ANY = ['status', 'show-ref', 'for-each-ref', 'rev-parse', 'cat-file', 'ls-files', 'ls-tree', 'merge-base', 'check-ref-format', 'fsck', 'restore', 'stash store', 'worktree unlock',
  // `--`: options have ended, so it can only make a branch that isn't there.
  'branch --'];
/** Commands with no arguments: with some they would take diff options or delete. */
const GIT_BARE = ['branch', 'branch --list', 'branch --all', 'stash list', 'worktree list', 'worktree list --porcelain', 'worktree repair', 'reflog'];
export const ASSIST_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep'];

const SHELL = ['>', '<', '|', '&', ';', '$', '`', '\\', '"', "'", '{', '(', '\n'];
const NEVER = ['push', 'fetch', 'pull', 'clone', 'remote', 'config', 'submodule', 'update-ref', 'ls-remote', 'send-pack', 'credential', 'filter-branch', 'branch -D', 'branch -d', 'branch -M', 'branch -m', 'branch -f', 'stash drop', 'stash clear', 'stash pop', 'worktree remove', 'worktree add', 'worktree prune', 'reset', 'clean', 'gc', 'reflog expire', 'reflog delete'];
/** Wherever a `.git` is: the checkout's own folder, and a worktree's `.git` file. */
const GIT_FILES = ['.git', '.git/**', '**/.git', '**/.git/**', '//**/.git', '//**/.git/**'];
/** Where a token can be: a remote's URL, a stored login. */
const TOKEN_FILES = ['.git/config', '**/.git/config', '//**/.git/config', '.git-credentials', '**/.git-credentials', '//**/.git-credentials'];

export const assistSettings = () => ({
  // For every command it runs. Even one that slipped through could reach no remote, run no hook and open no editor.
  env: {
    GIT_ALLOW_PROTOCOL: 'none', GIT_SSH_COMMAND: '/usr/bin/false', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', GIT_EDITOR: '/usr/bin/false', GIT_PAGER: 'cat',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false', GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: '',
  },
  permissions: {
    defaultMode: 'dontAsk',
    allow: ['Read', 'Edit', 'Write', 'Glob', 'Grep', ...GIT_ANY.map((c) => `Bash(git ${c} *)`), 'Bash(git status)', ...GIT_BARE.map((c) => `Bash(git ${c})`)],
    deny: [
      'WebFetch', 'WebSearch', ...TOKEN_FILES.map((f) => `Read(${f})`), ...GIT_FILES.flatMap((f) => [`Edit(${f})`, `Write(${f})`]), ...SHELL.map((c) => `Bash(*${c}*)`),
      ...['--ou', '--no-index', '--ext-diff', '--textconv', '--filters', '--edit'].map((o) => `Bash(*${o}*)`),
      ...NEVER.flatMap((c) => [`Bash(git ${c})`, `Bash(git ${c} *)`]), 'Bash(git -*)', 'Bash(gh *)', 'Bash(ssh *)', 'Bash(curl *)',
    ],
  },
});

/**
 * The launch arguments, with the settings file written to `dir`. `brief` is the folder the first message is in: the only
 * one outside the checkout the agent may read, and not where its own settings are.
 */
export function assistArgs(dir: string, brief: string): string[] {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(assistSettings(), null, 2) + '\n', { mode: 0o600 });
  return ['--restricted', '--strict-mcp-config', `--add-dir=${brief}`, `--tools=${ASSIST_TOOLS.join(',')}`, '--settings', file, '--permission-mode', 'dontAsk'];
}
