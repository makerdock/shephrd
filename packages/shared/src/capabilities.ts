/**
 * Agent tools: which MCP servers and skills each harness gives an orchestrator, the per-Workspace policy over them, and
 * what each running agent actually has. Names only: nothing here ever carries an env value, a header, a URL query string
 * or an argument, so no type in this file can hold a token. See docs/API.md "Agent tools".
 */

/** The harnesses Shephrd launches orchestrators on that have MCP/skill config Shephrd reads. */
export type CapabilityHarness = 'claude' | 'codex' | 'devin';

/**
 * Where an MCP server or skill comes from. `claudeai` is a claude.ai connector from the user's Claude account (live
 * only): Claude Code lists every one, connected or not, so one that `needs-auth` was most likely never connected and
 * clients don't count it as a problem.
 */
export type CapabilityScope = 'user' | 'project' | 'plugin' | 'shephrd' | 'composio' | 'claudeai';

/** How a harness talks to an MCP server. */
export type McpTransport = 'stdio' | 'http' | 'sse' | 'unknown';

/**
 * Why an MCP server is in the sensitive (opt-in) class:
 * - `private-data`: reads the screen, mail, meetings or private notes, or drives the computer (ledgerly, granola, cua…);
 * - `external-write`: can write to an outside service (linear, railway, figma, vercel…);
 * - `holds-secrets`: its config carries env vars, headers or a URL query string (values never read into Shephrd).
 */
export type SensitiveReason = 'private-data' | 'external-write' | 'holds-secrets';

/** One harness's view of one MCP server. */
export interface McpHarnessEntry {
  /** The harness's config lists it. */
  present: boolean;
  /** Listed and not switched off in that harness's own config (`enabled = false`, `disabled: true`). */
  enabled: boolean;
  scope: CapabilityScope;
  transport: McpTransport;
  /** stdio only: the command's basename (`npx`, `uvx`, `node`), never its path or arguments. Null otherwise. */
  command: string | null;
}

/** One MCP server, by name, across every harness. */
export interface McpInventoryEntry {
  /** The server's name as the harness config spells it (`figma`, `linear-server`, `plugin:shephrd:shephrd`). */
  name: string;
  harnesses: Partial<Record<CapabilityHarness, McpHarnessEntry>>;
  /** In the sensitive class: off for Sessions until the Workspace opts in. */
  sensitive: boolean;
  /** Empty when not sensitive. */
  sensitiveReasons: SensitiveReason[];
}

/** One skill, by name, across every harness. */
export interface SkillInventoryEntry {
  /** The skill's folder name (`fleet-task`), or `plugin:skill` for a plugin's. */
  name: string;
  /** Where each harness finds it, e.g. `{claude: 'user', devin: 'user'}`. */
  harnesses: Partial<Record<CapabilityHarness, CapabilityScope>>;
}

/** `GET /api/capabilities`: what every harness is configured with on this machine. */
export interface CapabilityInventory {
  mcps: McpInventoryEntry[];
  skills: SkillInventoryEntry[];
  /** Harness configs that couldn't be read or parsed, in words, with no file contents. */
  errors: string[];
  /** Epoch ms the inventory was built. */
  builtAt: number;
}

/**
 * One Workspace's policy (`GET/PUT /api/workspaces/:id/capabilities`). The default, `{mcp:{deny:[],optIn:[]},skills:
 * {deny:[]}}`, is "inherit": every orchestrator gets what its harness loads anyway, except that sensitive MCPs are off
 * for Sessions until named in `optIn`.
 */
export interface WorkspaceCapabilityPolicy {
  mcp: {
    /** MCP server names hidden from every orchestrator in the Workspace (Workspace agent and Sessions). */
    deny: string[];
    /** Sensitive MCP server names this Workspace's Sessions may use. */
    optIn: string[];
  };
  skills: {
    /** Skill names hidden from every orchestrator in the Workspace. */
    deny: string[];
  };
}

/** `GET /api/workspaces/:id/capabilities`: the policy, with the inventory it applies to. */
export interface WorkspaceCapabilities {
  workspaceId: string;
  policy: WorkspaceCapabilityPolicy;
  inventory: CapabilityInventory;
}

/** What one agent has of one MCP server. */
export type AgentMcpStatus = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'denied' | 'configured';

export interface AgentMcp {
  name: string;
  status: AgentMcpStatus;
  scope: CapabilityScope;
  /** Denied because it is sensitive and the Workspace hasn't opted in (as opposed to named in `deny`). */
  sensitive?: boolean;
}

export interface AgentSkill {
  name: string;
  scope: CapabilityScope;
  /** False when the Workspace's policy hides it. Hidden, not blocked: the skill's files stay readable. */
  enabled: boolean;
}

/**
 * `GET /api/agents/:paneId/capabilities` (`paneId` `workspace-agent:<workspaceId>` for a Workspace agent), and the SSE
 * `capabilities` event: what one agent has. `source: 'live'` is what the agent reported (the Workspace agent's `init` and
 * `mcpServerStatus()`); `config` is what Shephrd resolved at launch from the inventory and the policy.
 */
export interface AgentCapabilities {
  /** The Session's lead pane id, or `workspace-agent:<workspaceId>`. */
  paneId: string;
  workspaceId: string;
  harness: CapabilityHarness | 'opencode';
  mcps: AgentMcp[];
  skills: AgentSkill[];
  /** Plugin load errors the agent reported, in words. */
  pluginErrors: string[];
  observedAt: number;
  source: 'live' | 'config';
}

/** SSE: an agent's capabilities changed. */
export interface CapabilitiesEvent {
  type: 'capabilities';
  agent: AgentCapabilities;
}

/** One link the skills link would make, or made. */
export interface SkillLinkEntry {
  name: string;
  /** `~/.agents/skills/<name>`. */
  target: string;
  /** `~/.claude/skills/<name>`. */
  source: string;
}

/**
 * `GET /api/capabilities/skills-link` (the plan) and `POST`/`DELETE` (link, unlink): the one-time link of the user's Claude
 * skills into `~/.agents/skills`, which Codex and Devin read. It never overwrites: a name already in `~/.agents/skills`
 * is skipped. Unlinking removes only the symlinks Shephrd made (its manifest), and only while they still point where
 * Shephrd pointed them.
 */
export interface SkillLinkStatus {
  /** Shephrd's links are in place (its manifest is non-empty). */
  linked: boolean;
  /** What linking would add now. */
  toLink: SkillLinkEntry[];
  /** Names skipped because `~/.agents/skills` already has them. */
  skipped: string[];
  /** The links Shephrd made and would remove on unlink. */
  made: SkillLinkEntry[];
}
