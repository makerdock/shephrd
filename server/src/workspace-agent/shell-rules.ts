import { execFile } from 'node:child_process';
import { headlessEnv } from './scope.ts';

/**
 * The Workspace agent's shell rules, harness-neutral: what `guard()` enforces through the SDK's PreToolUse hook on
 * the sdk driver, and what `run_command` (orchestrator-tools.ts) enforces server-side on the acpx driver, where the
 * harness's own shell is denied wholesale by the permission policy — acpx policy matching is exact-token, never a
 * pattern, so destructive commands can only be caught here, in Shephrd's own code (docs/plans/orchestrator-harness.md).
 * One module for both, so the two enforcements can't drift.
 */

const READ_ONLY_COMMAND =
  /^(cd|pwd|ls|cat|head|tail|rg|grep|find|wc|tree|file|stat|echo|sort|uniq|cut|jq|git\s+(-C\s+\S+\s+)?(status|log|diff|show|branch|rev-parse|ls-files|remote|worktree\s+list|fetch|blame|describe|tag\s+-l)|gh\s+(pr|issue|run)\s+(view|list|status|checks|diff)|gh\s+repo\s+view|herdr\s+(api\s+snapshot|pane\s+(read|get|list)|agent\s+(get|list)|workspace\s+list|tab\s+list|worktree\s+list))(\s|$)/;

/**
 * Test, typecheck and build runs: non-destructive (they write build output and nothing else), so they run without a
 * prompt. The approval policy (docs/approval-policy.md) lists them with review workflows, subagent fan-outs and ticket-PR
 * merges into a fleet root branch; only merge to main, production deploys, creating repositories and destructive
 * commands (`DESTRUCTIVE_COMMAND`) go to the user.
 */
const SAFE_RUN_COMMAND =
  /^((npm|pnpm|yarn)\s+(run\s+)?(test|lint|typecheck|build|check)(:\S+)?|npx\s+(tsc|vitest|eslint)|node\s+--test|swift\s+(build|test)|xcodebuild\s+(build|test|build-for-testing)|cargo\s+(build|test|check|clippy)|go\s+(build|test|vet)|pytest|tsc)(\s|$)/;

/**
 * Commands the Workspace agent never runs, even in YOLO mode: they destroy work or change main outside a PR.
 * Force pushes, pushes to main/master, local merges and resets, branch/worktree deletion, `gh pr merge`, and `rm -rf`.
 */
export const DESTRUCTIVE_COMMAND =
  /\bgit\s+(-C\s+\S+\s+)?(push\b.*(--force|\s-f\b|\s\+|\b(main|master)\b)|merge\b|rebase\b|reset\s+--hard|clean\s+-\w*f|branch\s+-[dD]\b|worktree\s+remove|checkout\s+(main|master)\b|switch\s+(main|master)\b)|\bgh\s+pr\s+merge\b|\brm\s+-\w*[rR]\w*f|\brm\s+-\w*f\w*[rR]/;

/**
 * A shell command the Workspace agent may run without asking: every part of a `&&` / `||` / `;` / `|` chain is
 * read-only or a test/typecheck/build run (`SAFE_RUN_COMMAND`), and there is no redirect, command substitution or backtick anywhere. `find -exec/-delete` and
 * `--output` style flags make it ask too.
 */
export function isReadOnlyCommand(command: string): boolean {
  if (/[<>`]|\$\(|\bfind\b.*\s-(exec|delete|ok)\b|--output\b|\bsed\s+-i\b/.test(command.replace(/2>\/dev\/null/g, ''))) return false;
  const parts = command.split(/&&|\|\||;|\|/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => READ_ONLY_COMMAND.test(p) || SAFE_RUN_COMMAND.test(p));
}

/** The refusal `run_command` and the SDK guard share for a destructive command. */
export const DESTRUCTIVE_REFUSAL =
  'Refused: this could destroy work or change main outside a PR. Use `merge_pr` to merge a green PR (once the user says go) and `close_session` (discard) to drop work; delegate anything else to a Session.';

/** The output cap of one `run_command`: the tail is what a command's failure usually lives in. */
const OUTPUT_CAP = 30_000;
const TIMEOUT_CAP_S = 600;

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
}

/**
 * One shell command in the Workspace's root, for the `run_command` tool: the acpx harness's own shell is denied, so
 * every command the orchestrator runs comes through here, where the hard rules are enforced in Shephrd's code. A
 * destructive command is refused before it starts; anything else runs without asking (YOLO parity with the SDK
 * guard), visible in the chat as a tool call. Never a shell the harness controls: `execFile` on `/bin/sh -c`, no
 * herdr pane identity (a server started inside a pane would otherwise bind the command's own herdr calls to it).
 */
export function runShellCommand(root: string, command: string, timeoutSeconds?: number): Promise<CommandResult> {
  if (DESTRUCTIVE_COMMAND.test(command)) return Promise.resolve({ ok: false, exitCode: null, output: DESTRUCTIVE_REFUSAL });
  const timeoutMs = Math.min(Math.max(timeoutSeconds ?? 120, 1), TIMEOUT_CAP_S) * 1000;
  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-c', command],
      { cwd: root, env: headlessEnv() as NodeJS.ProcessEnv, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = `${stdout}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`;
        const trimmed = out.length > OUTPUT_CAP ? `…(earlier output dropped)\n${out.slice(-OUTPUT_CAP)}` : out;
        if (!err) return resolve({ ok: true, exitCode: 0, output: trimmed.trimEnd() || '(no output)' });
        const code = typeof err.code === 'number' ? err.code : null;
        const killed = err.killed || err.signal === 'SIGTERM';
        const note = killed ? `killed after ${timeoutMs / 1000}s` : `exit code ${code ?? 'unknown'}`;
        resolve({ ok: false, exitCode: code, output: `${trimmed.trimEnd()}${trimmed.trim() ? '\n' : ''}(${note})`.trim() });
      },
    );
  });
}
