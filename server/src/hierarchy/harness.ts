import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TabAgentKind } from '@shephrd/shared';
import { sessionLaunchArgs } from '../capabilities/launch.ts';
import type { SessionLaunchOptions } from '../capabilities/launch.ts';
import { config } from '../config.ts';
import { ensureShephrdMarketplace, marketplaceProblem } from '../setup/plugin-marketplace.ts';

/**
 * What differs per harness when Shephrd starts an agent. Claude Code learns its Shephrd role from the plugin's
 * SessionStart hook; Codex, OpenCode and Devin have no such hook installed, so their first message carries the same
 * line (`rolePreamble`). And each harness reads the shephrd MCP server from its own config (`plugins/<harness>/install.sh`
 * writes it); `setupWarning` says when it is missing, so a Session that can't report back is flagged at spawn.
 */

const NAMES: Record<TabAgentKind, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', devin: 'Devin' };
export const harnessName = (kind: string) => NAMES[kind as TabAgentKind] ?? kind;

/**
 * Relay Phase 1: a Codex pane starts no subagents. Both feature flags exist in Codex 0.174 (`codex features list`):
 * `multi_agent` (deprecated, on by default) and `multi_agent_v2` (stable, off by default). A `-c features.<name>=false`
 * for each is accepted at startup and `codex features list` then reports both false. Codex has no hook for a custom
 * message, so this is the whole block for it.
 */
export const CODEX_NO_SUBAGENTS = ['-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false'];

/**
 * Extra arguments a harness is started with, so it reaches its prompt without a startup menu nobody is watching. Codex:
 * `--no-daemon` (never attach to the shared app-server daemon, Codex Desktop's, which stops a fresh start on "Background
 * server has incompatible feature settings") and no update check (its "Update available" menu). Given a Workspace,
 * also the Session's MCP/skill enforcement from `capabilities/launch.ts` (`cwd` for the repo's `.mcp.json`, `paneId` to
 * publish its configured capabilities).
 */
export function launchArgs(kind: string, workspaceId?: string, opts: SessionLaunchOptions = {}): string[] {
  const base = kind === 'codex' ? ['--no-daemon', '-c', 'check_for_update_on_startup=false', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"', ...CODEX_NO_SUBAGENTS] : [];
  // With a Workspace: its Agent tools policy, enforced at launch (Claude `--settings` deny, Codex `-c` disable).
  // A local Claude Session gets its shephrd tools from the shephrd plugin: make sure its marketplace still exists first.
  if (kind === 'claude') ensureShephrdMarketplace();
  return workspaceId ? [...base, ...sessionLaunchArgs(kind, workspaceId, opts)] : base;
}

// ---- Unattended launch: trust, permission mode, first message ----------------------------------------------------

/**
 * The launch arguments that keep a spawned agent off its interactive gates, so a Session never waits on a prompt
 * nobody is watching. Only flags verified against the installed CLIs (`devin --help`, `claude --help`, `codex --help`,
 * `opencode --help`); a harness with no lever keeps the relay-and-alert path (the Session liveness check,
 * `workspace-agent/liveness.ts`) as its fallback.
 *
 * - Devin: `--respect-workspace-trust false` skips its workspace-trust check and `--permission-mode dangerous` runs
 *   its bypass mode, so mid-run allow/deny prompts (`Allow Exec(…)`) don't stall it either.
 * - Claude Code: `--permission-mode bypassPermissions` (its documented bypass; deny rules from `launchArgs`'s
 *   `--settings` file still hold in it). As root it is `auto` instead: Claude Code refuses the bypass under root
 *   ("--dangerously-skip-permissions cannot be used with root/sudo privileges") and exits at once, so the pane went
 *   back to its shell and every spawn timed out ("claude didn't become ready in 60 s"). `auto` is stricter than the
 *   bypass (a classifier reviews each action) and still runs unattended; a server should run as a normal user
 *   (deploy/vps/install.sh's `shephrd`), this only keeps one started as root (a dev box) working. Folder trust is not a CLI flag — `--trust-workspace` exists only on the
 *   `ultrareview` subcommand — so `trustWorktreeFolder` seeds its persisted trust record instead.
 * - Codex: `--dangerously-bypass-approvals-and-sandbox` (documented; `-a never -s danger-full-access` spelled out).
 * - OpenCode: nothing — permissions come from its `permission` config, not launch flags, and it has no folder-trust
 *   prompt. It relies on the liveness alert.
 */
export function unattendedArgs(kind: string, uid: number | undefined = process.getuid?.()): string[] {
  switch (kind) {
    case 'devin':
      return ['--respect-workspace-trust', 'false', '--permission-mode', 'dangerous'];
    case 'claude':
      return ['--permission-mode', uid === 0 ? 'auto' : 'bypassPermissions'];
    case 'codex':
      return ['--dangerously-bypass-approvals-and-sandbox'];
    default:
      return [];
  }
}

/** `<dataDir>/session-prompts/<id>.md`: a Session's first message on disk, written atomically at mode 0600. */
export function writePromptFile(id: string, text: string, dataDir: string = config.dataDir): string {
  const dir = path.join(dataDir, 'session-prompts');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  prunePromptFiles(dir);
  const file = path.join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.md`);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

/** Prompt files past this age are deleted on the next write, so the folder doesn't grow without bound. */
const PROMPT_FILE_TTL_MS = 30 * 24 * 3600_000;

function prunePromptFiles(dir: string, now = Date.now()) {
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    try {
      if (now - fs.statSync(path.join(dir, name)).mtimeMs > PROMPT_FILE_TTL_MS) fs.unlinkSync(path.join(dir, name));
    } catch {
      // A file that vanished or can't be statted isn't worth a spawn failure.
    }
  }
}

/**
 * The launch arguments that hand a Session its first message, so its first input arrives through the CLI's own prompt
 * mechanism instead of text typed into a possibly still-loading TUI. herdr's `agent.start` types the command line
 * into the pane's shell and refuses arguments containing control characters, and a typed line is bounded by the
 * terminal's canonical buffer — a multi-KB, multi-line brief can't ride argv, so the brief goes to a file
 * (`writePromptFile`) and the agent gets the file itself or a one-line pointer to it.
 *
 * - Devin: `--prompt-file <file>` — the file's full text is its first prompt.
 * - Claude Code, Codex: their positional `[prompt]`, a single line pointing at the file (their bypass mode above
 *   reads outside the worktree without asking). Must come last, after every flag.
 * - OpenCode and anything else: null — its `--prompt` flag exists, but a pointer would make its first act an
 *   external-directory read, which its own `permission` config prompts for; the typed `deliverWhenReady` is its more
 *   reliable mechanism, documented as the exception.
 */
export function firstMessageArgs(kind: string, promptFile: string): string[] | null {
  switch (kind) {
    case 'devin':
      return ['--prompt-file', promptFile];
    case 'claude':
    case 'codex':
      return [`Read ${promptFile} and follow it: it is your first message, the brief for this Session.`];
    default:
      return null;
  }
}

const home = () => os.homedir();

/** The line Claude Code's SessionStart hook adds for a Project agent, for harnesses that don't run that hook. */
export function rolePreamble(kind: string, workspaceName: string): string {
  if (kind === 'claude') return '';
  return `Shephrd: you are a Project agent in ${workspaceName}, running on ${harnessName(kind)}. Use the shephrd-project skill if you have it: report with the shephrd MCP tools report_to_workspace and report_plan.\n\n`;
}

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * Where each harness's shephrd MCP entry lives, whether it is there, and what to run when it isn't. Claude Code's
 * comes with its plugin, so for it the check is the plugin's install record: a Claude Session spawned without the
 * plugin had no `report_to_workspace` and nothing said so.
 */
const CHECKS: Partial<Record<TabAgentKind, { file: () => string; has: (text: string) => boolean; fix?: string }>> = {
  claude: {
    file: () => path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(home(), '.claude'), 'plugins', 'installed_plugins.json'),
    has: (t) => {
      try {
        return Object.keys((JSON.parse(t) as { plugins?: Record<string, unknown> }).plugins ?? {}).some((k) => k.startsWith('shephrd@'));
      } catch {
        return false;
      }
    },
    fix: 'run `claude plugin marketplace add <the shephrd repo>` then `claude plugin install shephrd@shephrd`',
  },
  codex: {
    file: () => path.join(process.env.CODEX_HOME ?? path.join(home(), '.codex'), 'config.toml'),
    has: (t) => /^\s*\[mcp_servers\.(shephrd|"shephrd")\]/m.test(t),
  },
  devin: {
    file: () => path.join(home(), '.config', 'devin', 'mcp_config.json'),
    has: (t) => {
      try {
        return !!(JSON.parse(t) as { mcpServers?: Record<string, unknown> }).mcpServers?.shephrd;
      } catch {
        return false;
      }
    },
  },
  opencode: {
    file: () => path.join(process.env.OPENCODE_CONFIG_DIR ?? path.join(home(), '.config', 'opencode'), 'opencode.json'),
    has: (t) => {
      try {
        return !!(JSON.parse(t) as { mcp?: Record<string, unknown> }).mcp?.shephrd;
      } catch {
        return false;
      }
    },
  },
};

/** Installed but switched off (`enabledPlugins["shephrd@…"]: false` in Claude's user settings): its MCP never loads. */
function claudePluginDisabled(): string | null {
  const stale = marketplaceProblem();
  if (stale) return stale;
  const file = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(home(), '.claude'), 'settings.json');
  try {
    const enabled = (JSON.parse(readText(file) ?? '{}') as { enabledPlugins?: Record<string, unknown> }).enabledPlugins ?? {};
    const off = Object.keys(enabled).some((k) => k.startsWith('shephrd@') && enabled[k] === false);
    return off ? `Claude Code has the shephrd plugin switched off in ${file}, so this Session can't report back: set enabledPlugins["shephrd@…"] to true.` : null;
  } catch {
    return null;
  }
}

/** Null when the harness can reach the shephrd MCP tools, else what to run so it can. */
export function setupWarning(kind: string): string | null {
  const check = CHECKS[kind as TabAgentKind];
  if (!check) return null;
  const text = readText(check.file());
  if (text && check.has(text)) return kind === 'claude' ? claudePluginDisabled() : null;
  const what = kind === 'claude' ? 'shephrd plugin' : 'shephrd MCP server';
  return `${harnessName(kind)} has no ${what} in ${check.file()}, so this Session can't report back: ${check.fix ?? `run plugins/${kind}/install.sh in the shephrd repo`}.`;
}

/**
 * Seed the folder-trust record the harness itself writes on "Yes, I trust", ahead of launch, so a new worktree's trust
 * prompt never draws — only for a folder Shephrd just made or opened. Covers the two harnesses that persist trust:
 *
 * - Claude Code: `projects[<cwd>].hasTrustDialogAccepted` in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`).
 *   Read–modify–write keeps every other key; an unparsable file is left alone rather than clobbered.
 * - Codex: a `[projects."<cwd>"] trust_level = "trusted"` block in `$CODEX_HOME/config.toml` (`~/.codex/config.toml`),
 *   appended like `plugins/codex/install.sh` writes the MCP server. A path that already has a projects entry is left
 *   as it is — an explicit user choice is never overridden.
 *
 * Devin and OpenCode keep no persisted folder trust (Devin's check is skipped by `unattendedArgs`; OpenCode doesn't
 * ask), so there is nothing to seed. Whatever this misses, `acceptOwnWorktreeTrust` still answers on screen.
 */
export function trustWorktreeFolder(kind: string, cwd: string): void {
  try {
    if (kind === 'claude') trustClaudeFolder(cwd);
    else if (kind === 'codex') trustCodexFolder(cwd);
  } catch (err) {
    console.error(`[harness] trust seeding for ${kind} in ${cwd} failed:`, (err as Error).message);
  }
}

function trustClaudeFolder(cwd: string): void {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? home();
  const file = path.join(dir, '.claude.json');
  let json: { projects?: Record<string, Record<string, unknown>> };
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof json;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return; // not JSON — never overwrite the user's global state on a guess
    json = {};
  }
  if (!json.projects || typeof json.projects !== 'object') json.projects = {};
  const entry = (json.projects[cwd] ??= {});
  if (entry.hasTrustDialogAccepted === true) return;
  entry.hasTrustDialogAccepted = true;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function trustCodexFolder(cwd: string): void {
  const file = path.join(process.env.CODEX_HOME ?? path.join(home(), '.codex'), 'config.toml');
  const escaped = cwd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const header = `[projects."${escaped}"]`;
  const text = readText(file);
  if (text?.includes(header)) return; // already has an entry — whatever it says is the user's
  const block = `${header}\ntrust_level = "trusted"\n`;
  if (text === null) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, block, { mode: 0o600 });
    return;
  }
  fs.appendFileSync(file, `${text.endsWith('\n') || !text ? '' : '\n'}\n${block}`);
}
