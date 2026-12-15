import type { CapabilityHarness } from './capabilities.ts';

// The Skills wire contract (docs/API.md "Skills"): skills imported from skills.sh or GitHub into Shephrd's registry,
// each Workspace's own project skills, the catalog, and the review/import/enable/update/copy requests.
// Swift mirrors: mac/Sources/Shephrd/Models/Skills.swift. Skill content and skills.sh responses are untrusted.

/** Only user-level skills live in the registry; project skills are read from the Workspace's checkout. */
export type SkillScope = 'user';
export type SkillState = 'pending-review' | 'enabled' | 'disabled';
export type SkillSourceKind = 'skills.sh' | 'github' | 'workspace' | 'builtin';

/** The folders a project skill can sit in. */
export type ProjectSkillDir = '.claude/skills' | '.agents/skills' | '.devin/skills' | '.cognition/skills' | '.opencode/skills';

export interface SkillSource {
  kind: SkillSourceKind;
  /** `owner/repo` for `skills.sh` and `github`. */
  repo?: string;
  skillId?: string;
  /** The skill's folder inside the repo (or the Workspace). */
  path: string;
  /** The 40-hex commit SHA the content was fetched at. */
  ref: string;
  treeSha?: string;
  /** What the user asked for (a branch or tag), before it was pinned to `ref`. */
  requestedRef?: string;
  /** Set when `kind` is `workspace`. */
  workspaceId?: string;
}

/** Something in a skill's files the reviewer must look at. */
export interface SkillFlag {
  kind: 'non-markdown' | 'executable' | 'script' | 'shebang' | 'allowed-tools' | 'inline-command' | 'large' | 'symlink';
  path?: string;
  note: string;
}

export interface SkillAuditVerdict {
  verdict: string;
  alerts?: number;
}

/** The three skills.sh audits. */
export interface SkillAudits {
  genTrust?: SkillAuditVerdict;
  socket?: SkillAuditVerdict;
  snyk?: SkillAuditVerdict;
  fetchedAt: number;
}

/** A skill in Shephrd's registry (`<dataDir>/skills/skills.json`); its files are in the content store under `hash`. */
export interface InstalledSkill {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  state: SkillState;
  source: SkillSource;
  /** `computedHash` of the stored content (skills-lock.json v2 algorithm). */
  hash: string;
  reviewedHash?: string;
  reviewedAt?: number;
  reviewedBy?: string;
  /** Also installed into every cloud box. `DENIED_SKILLS` always wins. */
  cloud: boolean;
  flags: SkillFlag[];
  audits?: SkillAudits;
  /** A newer upstream commit the daily check found. It is never applied without a review. */
  update?: { ref: string; hash: string; foundAt: number };
  /** Another skill (or a project skill) with the same name shadows or is shadowed by this one. */
  collision?: string;
}

/** One skill found in a Workspace's own checkout. */
export interface ProjectSkill {
  name: string;
  description: string;
  dirs: { dir: ProjectSkillDir; harnesses: CapabilityHarness[]; gitState: 'tracked' | 'untracked' | 'ignored' }[];
  hash: string;
  flags: SkillFlag[];
  provenance?: SkillSource;
  /** A user skill of the same name exists. */
  collidesWithUser: boolean;
}

/** `GET /api/skills` and the SSE `skills` payload. */
export interface SkillsOverview {
  installed: InstalledSkill[];
  /** The skill folders each harness reads, user and project level. */
  harnessRoots: Partial<Record<CapabilityHarness, { user: string[]; project: string[] }>>;
  builtAt: number;
}

/** `GET /api/workspaces/:id/skills` (phone-readable). */
export interface WorkspaceSkills {
  project: ProjectSkill[];
  /** The registry skills this Workspace sees; `hidden` when `policy.skills.deny` lists it. */
  user: { id: string; name: string; hidden: boolean }[];
  /** Names that exist both as a project and a user skill. */
  collisions: string[];
  scannedAt: number;
}

export interface CatalogSkill {
  id: string;
  /** `owner/repo`. */
  source: string;
  skillId: string;
  name: string;
  installs: number;
}

export interface CatalogResult {
  skills: CatalogSkill[];
  count: number;
  /** Served from cache because skills.sh could not be reached. */
  stale?: boolean;
}

export interface CatalogDetail extends CatalogSkill {
  stars?: number;
  firstSeen?: string;
  audits?: SkillAudits;
}

/** `GET /api/skills/:id/review`: what the reviewer sees before enabling or updating. */
export interface SkillReview {
  skill: InstalledSkill;
  /** At most 200: the flagged ones first, then the biggest (`summary` says how many there are). */
  files: { path: string; size: number; flag?: SkillFlag }[];
  /** Capped per kind except the rare critical ones; `summary.flagCounts` has the true counts. */
  flags: SkillFlag[];
  /** The whole skill in numbers, so a long file list can be summarised. */
  summary?: { fileCount: number; totalBytes: number; filesShown: number; flagCounts: Partial<Record<SkillFlag['kind'], number>> };
  /** The version's SKILL.md, cut at 32 KB. Show it as plain text, never render it. */
  skillMd?: string;
  /** For an update: what changed against the reviewed version. */
  diffFrom?: { ref: string; hash: string; changed: { path: string; status: 'added' | 'modified' | 'removed' }[]; /** All changes when `changed` is cut at 200. */ changedTotal?: number };
}

/** `POST /api/skills/import`: fetch into the store as `pending-review`. */
export interface SkillImportRequest {
  source: { repo: string; skillId?: string; path?: string; ref?: string } | { workspaceId: string; name: string };
}

/** `POST /api/skills/:id/enable`: `reviewedHash` must equal the skill's current `hash`. */
export interface SkillEnableRequest {
  reviewedHash: string;
  cloud?: boolean;
}

/** `POST /api/skills/:id/update`. */
export interface SkillUpdateRequest {
  toRef: string;
  reviewedHash: string;
}

/** `POST /api/skills/copy`: put a skill into another Workspace. */
export interface SkillCopyRequest {
  from: { kind: 'project'; workspaceId: string; name: string } | { kind: 'user'; id: string };
  toWorkspaceId: string;
  dirs: ('.claude/skills' | '.agents/skills')[];
  /** `pr`: a branch and a pull request on the target repo. `local`: untracked, listed in `.git/info/exclude`. */
  mode: 'pr' | 'local';
}

export interface SkillCopyResult {
  state: 'pr-opened' | 'written-local' | 'failed';
  branch?: string;
  prUrl?: string;
  files: string[];
  error?: string;
}

/** SSE: the registry changed. It replaces the overview whole. */
export interface SkillsEvent {
  type: 'skills';
  skills: SkillsOverview;
}

/** One version of a skill the user taught the Workspace agent in chat (docs/API.md "Taught skills"). Never overwritten. */
export interface TaughtSkillVersion {
  version: number;
  description: string;
  body: string;
  /** `draft`: waiting for the user's approval on a "Needs you" card; `rejected`: stays in the history. */
  status: 'published' | 'draft' | 'rejected';
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  /** `auto` for a first version. */
  approvedBy: string | null;
  approvedAt: number | null;
  /** The open approval request (`req_…`), while a draft waits. */
  approvalRequest: string | null;
}

/** A taught skill as listed: the version in force and any draft waiting. */
export interface TaughtSkillSummary {
  id: string;
  /** `owner` (every Workspace) or `workspace`. */
  scope: 'owner' | 'workspace';
  name: string;
  description: string;
  /** The published version in force; null when none. */
  live: number | null;
  draft: number | null;
  versions: number;
  updatedAt: number;
}

/** `GET /workspaces/:id/taught-skills/:name`: the whole history, newest first. */
export interface TaughtSkillDetail {
  id: string;
  scope: 'owner' | 'workspace';
  name: string;
  live: number | null;
  draft: number | null;
  versions: TaughtSkillVersion[];
}

/** Where a composer skill comes from: the Workspace's `.claude/skills`, the user's, a plugin's, or taught in chat. */
export type ComposerSkillSource = 'project' | 'user' | 'plugin' | 'taught';

/** One row of the composer's `/` autocomplete. Light on purpose: no body, no path. */
export interface ComposerSkill {
  /** What follows the slash: `fleet-task`, `plugin:skill`, a taught skill's name. */
  name: string;
  /** One line (at most 160 chars). Empty when the skill has none. */
  description: string;
  source: ComposerSkillSource;
}

/** A built-in chat command the composer completes next to the skills (none today: the group stays empty). */
export interface ComposerCommand {
  name: string;
  description: string;
}

/** `GET /api/workspaces/:id/composer-skills` (docs/API.md "Composer skills"): the `/` autocomplete's list. */
export interface ComposerSkills {
  skills: ComposerSkill[];
  commands: ComposerCommand[];
  /** Changes whenever `skills` does: the client keeps its cache while it is equal. */
  version: string;
}
