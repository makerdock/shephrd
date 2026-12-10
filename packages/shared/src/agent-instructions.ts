/**
 * What the agents of one Workspace are told and can use, read-only (the Workspace header's ⋯ menu):
 * `GET /api/workspaces/:id/agent-instructions`, `GET /api/workspaces/:id/agent-skills` and
 * `GET /api/workspaces/:id/agent-skills/:source/:name`. Swift mirrors: `Models/AgentInstructions.swift`.
 */

/** One AGENTS.md / CLAUDE.md in the Workspace's checkout. */
export interface InstructionFile {
  /** Repo-relative path, `/`-separated (`CLAUDE.md`, `server/AGENTS.md`). */
  path: string;
  /** `AGENTS.md` or `CLAUDE.md`. */
  name: string;
  /** Root file, or one in a sub-folder. */
  nested: boolean;
  bytes: number;
  /** The text, cut at 64 KB when `truncated`. */
  content: string;
  truncated: boolean;
}

/** The playbook as `read_playbook` gives it to the Workspace agent. */
export interface InstructionPlaybook {
  global: string;
  /** This Workspace's override; null when it has none. */
  workspace: string | null;
  /** Global, then the override on top: what the agent follows. */
  effective: string;
}

/** One fixed block of the prompt Shephrd gives every Session. */
export interface BriefSection {
  id: string;
  title: string;
  text: string;
}

/** `GET /api/workspaces/:id/agent-instructions`. */
export interface AgentInstructions {
  workspaceId: string;
  /** False for a Workspace with no folder: `files` is then empty. */
  hasRepo: boolean;
  files: InstructionFile[];
  /** More AGENTS.md / CLAUDE.md files than were read (40). */
  filesCapped: boolean;
  playbook: InstructionPlaybook;
  brief: BriefSection[];
}

export type AgentSkillSource = 'project' | 'taught';

/** One skill a Workspace's agents have: the repo's own, or one taught in chat. */
export interface AgentSkillEntry {
  name: string;
  description: string;
  source: AgentSkillSource;
  /** Where it lives: `.claude/skills/<name>` for a project skill; `Taught · Workspace` / `Taught · owner` for a taught one. */
  location: string;
}

/** `GET /api/workspaces/:id/agent-skills`. */
export interface AgentSkillList {
  workspaceId: string;
  hasRepo: boolean;
  skills: AgentSkillEntry[];
}

/** `GET /api/workspaces/:id/agent-skills/:source/:name`: the skill's SKILL.md. */
export interface AgentSkillContent {
  name: string;
  source: AgentSkillSource;
  location: string;
  content: string;
  truncated: boolean;
}
