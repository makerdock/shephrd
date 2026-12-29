import fs from 'node:fs';
import path from 'node:path';
import type { CapabilityInventory, WorkspaceCapabilityPolicy } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * Per-Workspace Agent tools policy, in `<dataDir>/capabilities.json` (mode 0600): which MCP servers and skills each
 * Workspace hides from its orchestrators, and which sensitive MCP servers its Sessions may use. A Workspace with no
 * entry inherits (`defaultPolicy()`): every orchestrator gets what its harness loads anyway, except that sensitive MCPs
 * stay off for Sessions until opted in.
 *
 * Opting a sensitive MCP in or out appends a line to `<dataDir>/capabilities-audit.jsonl` (0600). Names only: the file
 * never carries a config value, a URL or an argument. (Not `audit.ts`: that one is the fleet audit.)
 */

/** Where a policy applies: a Session's orchestrator, or the Workspace agent (the user's own chat). */
export type PolicyTarget = 'session' | 'workspace-agent';

/** What `resolve` hides from one orchestrator. */
export interface ResolvedCapabilities {
  /** Every MCP server name to hide: `mcp.deny`, plus `sensitiveDenied` for a Session. Sorted, unique. */
  deniedMcps: string[];
  /** Skill names to hide (`skills.deny`). Sorted, unique. */
  deniedSkills: string[];
  /** The part of `deniedMcps` that is hidden only because it is sensitive and not opted in. Sorted, unique. */
  sensitiveDenied: string[];
}

/** One line of `capabilities-audit.jsonl`. */
export interface CapabilityAuditLine {
  /** Epoch ms. */
  at: number;
  workspaceId: string;
  mcp: string;
  action: 'opt-in' | 'opt-out';
  /** Who changed it (`user` from the app, or an agent label). */
  by: string;
}

/** A policy the server refuses to store (a bad name or Workspace id). The message is safe to show. */
export class PolicyError extends Error {}

interface PolicyFile {
  workspaces: Record<string, WorkspaceCapabilityPolicy>;
}

const file = () => path.join(config.dataDir, 'capabilities.json');
export const auditFile = () => path.join(config.dataDir, 'capabilities-audit.jsonl');

/**
 * An MCP server or skill name as a harness config spells it: `figma`, `linear-server`, `plugin:shephrd:shephrd`,
 * `fleet-task`. No whitespace, slashes, quotes or control characters, so a name can never smuggle a path or a value.
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;

/** The "inherit" policy: nothing denied, nothing sensitive opted in. */
export function defaultPolicy(): WorkspaceCapabilityPolicy {
  return { mcp: { deny: [], optIn: [] }, skills: { deny: [] } };
}

function readFile(): PolicyFile {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<PolicyFile>;
    if (raw && typeof raw.workspaces === 'object' && raw.workspaces && !Array.isArray(raw.workspaces)) return { workspaces: raw.workspaces };
  } catch {
    // No file yet (or an unreadable one): every Workspace inherits.
  }
  return { workspaces: {} };
}

function writeFile(f: PolicyFile) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
  fs.chmodSync(file(), 0o600);
}

/** A stored list, read leniently: strings that are valid names, de-duped, sorted. */
function cleanList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((s): s is string => typeof s === 'string' && NAME.test(s)))].sort();
}

/** A list from a caller, read strictly: anything that isn't a valid name is a `PolicyError`. De-duped, sorted. */
function checkList(v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new PolicyError(`${field} must be a list of names`);
  const out = new Set<string>();
  for (const s of v) {
    const name = typeof s === 'string' ? s.trim() : s;
    if (typeof name !== 'string' || !NAME.test(name)) throw new PolicyError(`${field} has an invalid name`);
    out.add(name);
  }
  return [...out].sort();
}

function checkWorkspace(workspaceId: string) {
  if (typeof workspaceId !== 'string' || !workspaceId.trim() || workspaceId.length > 200) throw new PolicyError('invalid Workspace id');
}

/** A stored policy, normalized (missing fields default, bad names dropped). */
function normalize(raw: unknown): WorkspaceCapabilityPolicy {
  const p = (raw ?? {}) as { mcp?: { deny?: unknown; optIn?: unknown }; skills?: { deny?: unknown } };
  return {
    mcp: { deny: cleanList(p.mcp?.deny), optIn: cleanList(p.mcp?.optIn) },
    skills: { deny: cleanList(p.skills?.deny) },
  };
}

/** A Workspace's policy; the default ("inherit") when it has none. */
export function getPolicy(workspaceId: string): WorkspaceCapabilityPolicy {
  const stored = readFile().workspaces[workspaceId];
  return stored ? normalize(stored) : defaultPolicy();
}

/**
 * Validate and store a Workspace's policy (names checked, lists de-duped and sorted), and audit every sensitive MCP
 * opted in or out against the stored one. Throws `PolicyError` on a bad name; nothing is written then.
 * Returns the stored policy.
 */
export function setPolicy(workspaceId: string, policy: WorkspaceCapabilityPolicy, by = 'user', now: number = Date.now()): WorkspaceCapabilityPolicy {
  checkWorkspace(workspaceId);
  const p = (policy ?? {}) as Partial<WorkspaceCapabilityPolicy>;
  const next: WorkspaceCapabilityPolicy = {
    mcp: { deny: checkList(p.mcp?.deny, 'mcp.deny'), optIn: checkList(p.mcp?.optIn, 'mcp.optIn') },
    skills: { deny: checkList(p.skills?.deny, 'skills.deny') },
  };
  const f = readFile();
  const prev = f.workspaces[workspaceId] ? normalize(f.workspaces[workspaceId]) : defaultPolicy();
  f.workspaces[workspaceId] = next;
  writeFile(f);

  const before = new Set(prev.mcp.optIn);
  const after = new Set(next.mcp.optIn);
  const lines: CapabilityAuditLine[] = [
    ...next.mcp.optIn.filter((m) => !before.has(m)).map((mcp) => ({ at: now, workspaceId, mcp, action: 'opt-in' as const, by })),
    ...prev.mcp.optIn.filter((m) => !after.has(m)).map((mcp) => ({ at: now, workspaceId, mcp, action: 'opt-out' as const, by })),
  ];
  if (lines.length) appendAudit(lines);
  return next;
}

function appendAudit(lines: CapabilityAuditLine[]) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  // Only the five named fields, so nothing else a caller passes can reach the file.
  const text = lines.map((l) => JSON.stringify({ at: l.at, workspaceId: l.workspaceId, mcp: l.mcp, action: l.action, by: l.by })).join('\n') + '\n';
  fs.appendFileSync(auditFile(), text, { mode: 0o600 });
  fs.chmodSync(auditFile(), 0o600);
}

/**
 * Shephrd's own MCP server (the Claude plugin's `plugin:shephrd:shephrd`, or `shephrd` in Codex, Devin and OpenCode).
 * It carries `report_to_workspace` and the `todo_*` tools, so a Session without it cannot report back: no policy, sensitive
 * rule or stale entry may hide it from a launch.
 */
export function isShephrdServer(name: string): boolean {
  return /^(plugin:shephrd:)?shephrd$/i.test(name);
}

/**
 * Pure: what one orchestrator in the Workspace has hidden. `mcp.deny` and `skills.deny` apply to both targets. A
 * sensitive MCP in the inventory is denied for a `session` unless named in `optIn`; the Workspace agent keeps sensitive
 * MCPs (it is the user's own chat). A name denied outright is never also counted in `sensitiveDenied`.
 */
export function resolve(policy: WorkspaceCapabilityPolicy, inventory: CapabilityInventory, target: PolicyTarget): ResolvedCapabilities {
  const deny = new Set(policy.mcp.deny.filter((n) => !isShephrdServer(n)));
  const optIn = new Set(policy.mcp.optIn);
  const sensitiveDenied =
    target === 'session'
      ? [...new Set(inventory.mcps.filter((m) => !isShephrdServer(m.name) && m.sensitive && !optIn.has(m.name) && !deny.has(m.name)).map((m) => m.name))].sort()
      : [];
  return {
    deniedMcps: [...new Set([...deny, ...sensitiveDenied])].sort(),
    deniedSkills: [...new Set(policy.skills.deny)].sort(),
    sensitiveDenied,
  };
}
