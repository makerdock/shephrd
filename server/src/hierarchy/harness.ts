import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TabAgentKind } from '@shephrd/shared';
import { sessionLaunchArgs } from '../capabilities/launch.ts';
import type { SessionLaunchOptions } from '../capabilities/launch.ts';

/**
 * What differs per harness when Shephrd starts an agent. Claude Code learns its Shephrd role from the plugin's
 * SessionStart hook; Codex, OpenCode and Devin have no such hook installed, so their first message carries the same
 * line (`rolePreamble`). And each harness reads the shephrd MCP server from its own config (`plugins/<harness>/install.sh`
 * writes it); `setupWarning` says when it is missing, so a Session that can't report back is flagged at spawn.
 */

const NAMES: Record<TabAgentKind, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', devin: 'Devin' };
export const harnessName = (kind: string) => NAMES[kind as TabAgentKind] ?? kind;

/**
 * Extra arguments a harness is started with, so it reaches its prompt without a startup menu nobody is watching. Codex:
 * `--no-daemon` (never attach to the shared app-server daemon, Codex Desktop's, which stops a fresh start on "Background
 * server has incompatible feature settings") and no update check (its "Update available" menu). Given a Workspace,
 * also the Session's MCP/skill enforcement from `capabilities/launch.ts` (`cwd` for the repo's `.mcp.json`, `paneId` to
 * publish its configured capabilities).
 */
export function launchArgs(kind: string, workspaceId?: string, opts: SessionLaunchOptions = {}): string[] {
  const base = kind === 'codex' ? ['--no-daemon', '-c', 'check_for_update_on_startup=false'] : [];
  // With a Workspace: its Agent tools policy, enforced at launch (Claude `--settings` deny, Codex `-c` disable).
  return workspaceId ? [...base, ...sessionLaunchArgs(kind, workspaceId, opts)] : base;
}

/** The line Claude Code's SessionStart hook adds for a Project agent, for harnesses that don't run that hook. */
export function rolePreamble(kind: string, workspaceName: string): string {
  if (kind === 'claude') return '';
  return `Shephrd: you are a Project agent in ${workspaceName}, running on ${harnessName(kind)}. Use the shephrd-project skill if you have it: report with the shephrd MCP tools report_to_workspace and report_plan.\n\n`;
}

const home = () => os.homedir();
const readText = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Where each harness's shephrd MCP entry lives, and whether it is there. Claude Code's comes with its plugin. */
const CHECKS: Partial<Record<TabAgentKind, { file: () => string; has: (text: string) => boolean }>> = {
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

/** Null when the harness can reach the shephrd MCP tools, else what to run so it can. */
export function setupWarning(kind: string): string | null {
  const check = CHECKS[kind as TabAgentKind];
  if (!check) return null;
  const text = readText(check.file());
  if (text && check.has(text)) return null;
  return `${harnessName(kind)} has no shephrd MCP server in ${check.file()}, so this Session can't report back: run plugins/${kind}/install.sh in the shephrd repo.`;
}
