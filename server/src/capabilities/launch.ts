import fs from 'node:fs';
import path from 'node:path';
import type { CapabilityHarness, CapabilityInventory, WorkspaceCapabilityPolicy } from '@shephrd/shared';
import { config } from '../config.ts';
import { codexMirrorForLaunch, mirrorSkipNote } from './codex-mirror.ts';
import type { CodexMirror } from './codex-mirror.ts';
import { capabilityInventory } from './inventory.ts';
import type { InventoryOptions } from './inventory.ts';
import { getPolicy, isShephrdServer, resolve } from './policy.ts';
import type { ResolvedCapabilities } from './policy.ts';
import { configuredCapabilities, setAgentCapabilities } from './status.ts';

/**
 * Session launch enforcement: turns a Workspace's Agent tools policy (`resolve(policy, inventory, 'session')`) into the
 * arguments a harness is started with. `hierarchy/harness.ts` `launchArgs(kind, workspaceId, …)` is the only caller.
 *
 * - Claude: a settings file `<dataDir>/capabilities/<ws>.claude.json` (0600, names only) passed with `--settings`. It holds
 *   `permissions.deny` (`mcp__<server>` per denied server, `Skill(<name>)` per hidden skill; deny rules hold in bypass
 *   mode) and `enabledMcpjsonServers` for the repo's own `.mcp.json` servers that are not denied, so a fresh worktree
 *   doesn't stop on (or silently skip) the project-server approval. `--settings` merges with the user's settings; their
 *   own files are never written.
 * - Codex: `-c mcp_servers.<name>.enabled=false` per denied server, only for names Codex's own config has (an override
 *   for a name it doesn't have is a hard startup error, docs/plans/agent-tools-spikes.md V3b).
 *   Then the mirror (`codex-mirror.ts`): `-c mcp_servers.<name>.command=…/args=…` or `url=…` for each Claude user
 *   server Codex lacks that the policy allows and whose config holds no secret.
 * - Devin, OpenCode: nothing (no per-launch lever; see the spikes doc).
 */

/** A Claude settings file's content, as written. */
export interface ClaudeLaunchSettings {
  permissions: { deny: string[] };
  enabledMcpjsonServers?: string[];
}

/** What enforcement adds to one harness's launch. */
export interface LaunchPlan {
  /** Extra arguments, appended after the harness's own quiet-start flags. */
  args: string[];
  /** Claude only: the settings file to write (at `settingsFile`) before launch. Null when nothing needs enforcing. */
  settings: ClaudeLaunchSettings | null;
}

/** Inventory names are already checked; this keeps anything else (a stale or hand-edited name) out of argv and files. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;
/** A Codex `-c` dotted path segment that needs no quoting. */
const CODEX_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * The `mcp__…` prefix Claude gives a server's tools, which as a bare deny rule hides the whole server. Claude replaces
 * every character outside `[A-Za-z0-9_-]` with `_`; a plugin's server (`plugin:<plugin>:<server>` in the inventory) is
 * `mcp__plugin_<plugin>_<server>`.
 * `<plugin>` must be the plugin's manifest name (the inventory's job, `inventory.ts` `pluginName`), not its
 * `enabledPlugins` key: `vercel-plugin@vercel` exposes `mcp__plugin_vercel_vercel__*`.
 * A claude.ai connector (`claude.ai <Name>`) additionally has runs of `_` collapsed and edge `_` trimmed, as Claude Code
 * does for those names (`claude.ai Foo (beta)` → `mcp__claude_ai_Foo_beta`).
 */
export function claudeMcpRule(name: string): string {
  const plugin = name.match(/^plugin:([^:]+):(.+)$/);
  const raw = plugin ? `plugin_${plugin[1]}_${plugin[2]}` : name;
  let normalized = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  if (name.startsWith('claude.ai ')) normalized = normalized.replace(/_+/g, '_').replace(/^_|_$/g, '');
  return `mcp__${normalized}`;
}

/** Server names in a repo's `.mcp.json` (names only; nothing else is read out of it). Empty when there is none. */
export function mcpJsonServerNames(dir: string | null | undefined): string[] {
  if (!dir) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')) as { mcpServers?: unknown };
    const servers = raw?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
    return Object.keys(servers)
      .filter((n) => NAME.test(n))
      .sort();
  } catch {
    return [];
  }
}

/** Pure: Claude's settings and args for a resolved policy and the repo's `.mcp.json` server names. */
export function claudeLaunch(resolved: ResolvedCapabilities, projectServers: string[], settingsFile: string): LaunchPlan {
  const denied = new Set(resolved.deniedMcps.filter((n) => !isShephrdServer(n)));
  const deny = [
    ...new Set([
      ...[...denied].filter((n) => NAME.test(n)).map(claudeMcpRule),
      ...resolved.deniedSkills.filter((n) => NAME.test(n)).map((n) => `Skill(${n})`),
    ]),
  ];
  const allowed = [...new Set(projectServers.filter((n) => NAME.test(n) && !denied.has(n)))].sort();
  if (!deny.length && !allowed.length) return { args: [], settings: null };
  const settings: ClaudeLaunchSettings = { permissions: { deny } };
  if (allowed.length) settings.enabledMcpjsonServers = allowed;
  return { args: ['--settings', settingsFile], settings };
}

/** Pure: Codex's `-c` overrides, one per denied server that Codex's config has and has on. */
export function codexLaunch(resolved: ResolvedCapabilities, inventory: CapabilityInventory): LaunchPlan {
  const denied = new Set(resolved.deniedMcps.filter((n) => !isShephrdServer(n)));
  const args: string[] = [];
  for (const m of inventory.mcps) {
    const h = m.harnesses.codex;
    if (!denied.has(m.name) || !h?.present || !h.enabled || !CODEX_KEY.test(m.name)) continue;
    args.push('-c', `mcp_servers.${m.name}.enabled=false`);
  }
  return { args, settings: null };
}

/** `<dataDir>/capabilities/<ws>.claude.json`, the Workspace id reduced to a safe file name. */
export function settingsFile(workspaceId: string, dataDir: string = config.dataDir): string {
  return path.join(dataDir, 'capabilities', `${workspaceId.replace(/[^A-Za-z0-9_-]/g, '_')}.claude.json`);
}

/** Write a settings file atomically, mode 0600. */
function writeSettings(file: string, settings: ClaudeLaunchSettings) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export interface SessionLaunchOptions {
  /** The folder the Session runs in: its `.mcp.json` servers are the project ones. */
  cwd?: string | null;
  /** The Session's lead pane: when given, its `source: 'config'` capabilities are published. */
  paneId?: string;
  /** Tests: where settings files go. Defaults to `config.dataDir`. */
  dataDir?: string;
  /** Tests: inventory options (temp HOME). */
  inventory?: InventoryOptions;
  /** Tests: the policy, instead of the stored one. */
  policy?: WorkspaceCapabilityPolicy;
  now?: number;
}

const HARNESSES: readonly CapabilityHarness[] = ['claude', 'codex', 'devin'];

/**
 * The enforcement args for one Session launch in `workspaceId`, writing Claude's settings file first. Publishes the
 * Session's `source: 'config'` capabilities when `paneId` is given (Devin's with nothing denied: nothing is enforced
 * there, so it gets what its config loads). OpenCode: no args, nothing published (not a `CapabilityHarness`).
 * A failure to write the settings file throws: a Session never starts with its policy silently dropped.
 */
export function sessionLaunchArgs(kind: string, workspaceId: string, opts: SessionLaunchOptions = {}): string[] {
  if (!(HARNESSES as readonly string[]).includes(kind)) return [];
  const harness = kind as CapabilityHarness;
  const inventory = capabilityInventory({ ...opts.inventory, projectDirs: opts.cwd ? [opts.cwd] : opts.inventory?.projectDirs });
  const resolved = resolve(opts.policy ?? getPolicy(workspaceId), inventory, 'session');
  let plan: LaunchPlan = { args: [], settings: null };
  let mirror: CodexMirror | null = null;
  if (harness === 'claude') {
    const file = settingsFile(workspaceId, opts.dataDir);
    plan = claudeLaunch(resolved, mcpJsonServerNames(opts.cwd), file);
    if (plan.settings) writeSettings(file, plan.settings);
  } else if (harness === 'codex') {
    plan = codexLaunch(resolved, inventory);
    // After the disable flags: the mirror only adds names Codex lacks, so the two never touch the same server.
    mirror = codexMirrorForLaunch(inventory, resolved, opts.inventory?.home);
    plan = { ...plan, args: [...plan.args, ...mirror.args] };
  }
  if (opts.paneId) {
    const shown = harness === 'devin' ? { deniedMcps: [], deniedSkills: [], sensitiveDenied: [] } : resolved;
    const configured = configuredCapabilities(opts.paneId, workspaceId, harness, inventory, shown, opts.now);
    if (mirror) {
      // Mirrored servers load like configured ones; skipped ones are named (no config values) so the user can add them.
      const mcps = [...configured.mcps, ...mirror.mirrored.map((name) => ({ name, status: 'configured' as const, scope: 'user' as const }))];
      configured.mcps = mcps.sort((a, b) => a.name.localeCompare(b.name));
      configured.pluginErrors = [...configured.pluginErrors, ...mirror.skipped.map((s) => mirrorSkipNote(s.name, s.reason))];
    }
    setAgentCapabilities(configured);
  }
  return plan.args;
}
