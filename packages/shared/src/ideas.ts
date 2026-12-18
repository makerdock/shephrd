/**
 * Ideas (#77): a product idea that is not a repo yet. Each one is a direct child folder of the ideas home
 * (`SHEPHRD_IDEAS_DIR`, default `~/Documents/code/expeiremnts`) holding an `IDEA.md`; any other folder there is ignored.
 * `IDEA.md` is the source of truth for the name, the pitch and which of its checklist items are done (`[x]`);
 * Shephrd's own store adds what a Markdown file can't hold (the planning agent's pane, an item being worked or in
 * review, artifacts, the brand choice, graduation). Served by `GET /api/ideas` and pushed live as the SSE `ideas` event.
 */

import type { ScreenPrompt } from './shephrd.ts';

/**
 * The things an idea needs before it graduates to a Workspace, in this order: Research → PRD → User flows → Screens →
 * Landing page → Brand & design system. `research` and `landing` came later: an idea whose IDEA.md has no line for one
 * of them (every idea made before they existed) simply doesn't have that item, so older ideas keep their four.
 */
export type IdeaItemId = 'research' | 'prd' | 'flows' | 'screens' | 'landing' | 'brand';

/**
 * `done` ⇔ the item is checked (`[x]`) in IDEA.md, whatever the store says. `working`: an agent is producing it.
 * `review`: produced, waiting on your approval. `failed`: the last run failed (`detail` says why). `todo`: none of those.
 */
export type IdeaItemStatus = 'todo' | 'working' | 'review' | 'done' | 'failed';

/** How far an item's run is (e.g. 3 of 8 screens), and what it is on now. */
export interface IdeaProgress {
  done: number;
  total: number;
  current?: string | null;
}

export interface IdeaItem {
  id: IdeaItemId;
  /**
   * "Research" · "PRD" · "User flows" · "Screens" · "Landing page" · "Brand & design system" ("Logo & branding" on an
   * idea without a landing page, whose brand step is the older one: three logo directions from the PRD).
   */
  label: string;
  status: IdeaItemStatus;
  /** Idea-relative paths of this item's outputs that exist now (a folder item lists the files in it). */
  files: string[];
  /** The artifact (art-…) that presents this item for review, when one was published. */
  artifactId?: string | null;
  /** One line about the item's state ("Waiting on your pick", the failure). */
  detail?: string | null;
  progress?: IdeaProgress | null;
  /**
   * The herdr pane of the agent working on this item now, kept once it is done so the row can still open that agent's
   * transcript (a pane that left is served from Shephrd's persisted copy). Several items share the planning agent's pane.
   */
  paneId?: string | null;
  /** ISO 8601: when this item's current or last run was asked for. Where in `paneId`'s chat the item began; re-runs overwrite it. */
  startedAt?: string | null;
  /** Which kind of agent `paneId` is: the idea's `planning` agent (Claude Code), or a `codex` job tab (the brand's logos). */
  agent?: 'planning' | 'codex' | null;
  /**
   * Idea-relative path of the file this item produced and that exists now (`research/RESEARCH.md`, `docs/PRD.md`,
   * `landing/LANDING.md`, `design/brand/DESIGN.md`; IDEA.md can move it). Null when it was never written or was deleted.
   */
  output?: string | null;
  /** Image URLs among `files` (`/api/ideas/:id/files/<path>`): logos, mockups, the landing page's screenshots. */
  media?: string[];
  /**
   * The step's preview image URL (`/api/ideas/:id/files/<path>`), its visual proof: a doc step's diagram or summary
   * card (`docs/previews/PRD.png`, server `ideas/preview.ts`), the design system's sheet (`design/brand/preview.png`),
   * else the step's first image (the landing page's desktop shot, a logo). Absent until there is one.
   */
  preview?: string | null;
  /**
   * The agent producing it is stuck on a terminal prompt (`Idea.needsYou`): the apps say "Needs you" instead of
   * "Working" until it is answered. Also set on an approved (`done`) Screens item while its mockups' Codex tab is stuck.
   */
  needsYou?: boolean;
  /**
   * The step made no progress for a while and what it was waiting on is not there (the brand's logos): `expected` names
   * the output, `found` the real files under `design/brand/`. The item is `failed` with this in `detail`; a `recheck`
   * answer (`POST /ideas/:id/answer`) normalises what is there and completes it without redrawing. Absent otherwise.
   */
  stuck?: IdeaStuck | null;
}

/** What a stuck step expected and what it found (`IdeaItem.stuck`). */
export interface IdeaStuck {
  expected: string;
  found: string[];
}

/** One logo and branding direction to pick from (the brand item's review). */
export interface IdeaBrandOption {
  /** 1-based, as shown. */
  n: number;
  name: string;
  tagline: string;
  /** `/api/ideas/:id/files/<path>` of its logo, or null while it is being drawn. */
  logoUrl: string | null;
  palette: { name: string; hex: string }[];
}

/**
 * What producing the visual items will take, before you start them: images to draw and their time and cost.
 * `billing`: `chatgpt-plan` when Codex image generation runs on the ChatGPT login (no per-image charge; `usdPerImageApi`
 * is what the API would have cost), `api-key` when it is billed per image.
 */
export interface IdeaEstimate {
  logos: number;
  screens: number;
  images: number;
  secondsPerImage: number;
  usdPerImageApi: number;
  billing: 'chatgpt-plan' | 'api-key';
}

/**
 * Where an idea is (#96): `note`, a title and a line in Shephrd's store (no folder, no agent) until you start its
 * checklist; `active`, a folder in the ideas folder with its checklist; `graduated`, a Workspace of its own now.
 */
export type IdeaStage = 'note' | 'active' | 'graduated';

export interface Idea {
  /** The folder name (a slug); a note's is `note-<8 hex>`. */
  id: string;
  name: string;
  /** For a note: the note itself (may be empty). */
  pitch: string;
  /** The idea folder's real path; null for a note, which has no folder yet. */
  root: string | null;
  /** Absent from older servers: treat absent as `active` (or `graduated` when `graduatedTo` is set). */
  stage?: IdeaStage;
  /**
   * Its checklist, in `IdeaItemId` order: all six for an idea made since Research and Landing page exist (and for a
   * note), the four of its IDEA.md for an older one. It graduates once every one of them is done.
   */
  items: IdeaItem[];
  /** How many items are done, 0..`items.length`. */
  done: number;
  /** The idea's planning agent (its chat): a herdr pane in the hidden `Ideas` workspace, while it runs. */
  agentPaneId?: string | null;
  brandOptions?: IdeaBrandOption[];
  /** The picked `IdeaBrandOption.n`. */
  brandChoice?: number | null;
  estimate?: IdeaEstimate | null;
  /**
   * One of the idea's agents (its planning agent or a Codex job) is stuck on a terminal prompt: the prompt, also on the
   * idea's `stuck:` card. The apps show the idea as "Needs you" while it is set.
   */
  needsYou?: ScreenPrompt | null;
  /** Set once the idea became a Workspace (a repo of its own). */
  graduatedTo?: { workspaceId: string | null; root: string; at: string } | null;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601: the newest change to IDEA.md, its outputs or its stored state. */
  updatedAt: string;
  /**
   * ISO 8601: the idea's last activity, which the stale rule measures from (never its creation time): the newest of
   * its IDEA.md change, a file its items point at, its last agent turn (any of its agents' transcript write or status
   * change), and for a note idea the note's last edit. Absent from older servers.
   */
  lastActivityAt?: string;
  /**
   * Set while the idea is archived: hidden from the Ideas list (the apps' "N archived" footer and ⌘K still show it),
   * never deleted; its folder and files stay exactly as they are. Absent or null: not archived.
   */
  archived?: IdeaArchive | null;
  /** ISO 8601: when it was last unarchived. The sweep leaves it alone for 5 days from then. */
  unarchivedAt?: string | null;
}

/**
 * Why an idea was archived: `graduated` (it became a Workspace), `stale` (no activity for 5 days),
 * `manual` (you archived it).
 */
export type IdeaArchiveReason = 'graduated' | 'stale' | 'manual';

export interface IdeaArchive {
  /** ISO 8601. */
  at: string;
  reason: IdeaArchiveReason;
}

/**
 * `POST /api/ideas/:id/archive` `{archived}` → `Idea`: archive it (`true`; its idle agents are stopped, busy ones left
 * running) or bring it back (`false`; `unarchivedAt` is set, so the sweep leaves it for another 5 days). Archiving never touches the folder.
 */
export interface ArchiveIdeaRequest {
  archived: boolean;
}

/**
 * `POST /api/ideas` (and the MCP tool `start_idea_from_description`). `name` is kept as given; without one, one AI
 * call names the idea from the description (1–3 words; the description's first words when that fails or takes over
 * ~5 s); `attachments` are `UploadedImage.path`s from `POST /api/ideas/uploads` (at most 5).
 */
export interface NewIdeaRequest {
  description: string;
  name?: string;
  attachments?: string[];
}

export interface NewIdeaResult {
  idea: Idea;
  /** Why its planning agent did not start (herdr not running…); the idea was made anyway. Null when it started. */
  agentError?: string | null;
}

/** `POST /api/ideas/notes`: jot a note idea (the MCP tool `jot_idea` too). `title` is required. */
export interface NewIdeaNoteRequest {
  title: string;
  note?: string;
}

/** `PATCH /api/ideas/:id` on a note: either field, or both. */
export interface UpdateIdeaNoteRequest {
  title?: string;
  note?: string;
}

/** `POST /api/ideas/:id/agent`: start the idea's planning agent, or with `restart` replace the running one. */
export interface StartIdeaAgentRequest {
  restart?: boolean;
}

export interface StartIdeaAgentResult {
  paneId: string;
  tabId: string;
  /** False when it was already running and was left as it is. */
  started: boolean;
}

/**
 * `GET /api/ideas/:id/graduate`: what graduating would do, for the confirm sheet. `destination` is the folder the idea
 * would move to (`~/Documents/code/<slug>`, `-2`… on a collision); `reason` says why it can't graduate yet (not every item done,
 * already graduated), null when it can.
 */
export interface GraduateIdeaPreview {
  destination: string;
  ready: boolean;
  reason: string | null;
}

/**
 * `POST /api/ideas/:id/graduate` (and the MCP tool `graduate_idea`): the idea moved to `root`, a repo with everything
 * committed, opened as Workspace `workspaceId`, whose Workspace agent got the brief; `card` is the "Create a GitHub
 * repo?" decision card (`ask:<id>`). The move is done even when a later step failed: `error` says which (herdr down…),
 * and posting again retries from opening the Workspace.
 */
export interface GraduateIdeaResult {
  idea: Idea;
  root: string;
  workspaceId: string | null;
  card: string | null;
  error: string | null;
}

/**
 * `POST /api/ideas/:id/rename`: the idea's new display name (free text, one line, 1–120 characters). Only the name
 * changes: IDEA.md's title, the herdr tab labels of the idea's agents, and so the Ideas list and ⌘K. The folder and the
 * id (its slug) stay as they are, so every path, link and running agent keeps working. A note idea's title is renamed.
 */
export interface RenameIdeaRequest {
  name: string;
}

export interface RenameIdeaResult {
  idea: Idea;
  /** The name before the rename. */
  previousName: string;
  /** herdr tabs relabelled (the planning agent's, the Codex jobs'). */
  tabsRenamed: number;
  /** Tabs whose relabel failed (herdr down…): the rename itself still stands. Null when none failed. */
  tabError?: string | null;
}

/**
 * `POST /api/ideas/:id/suggest-name` → a name for the idea, from its description (the same AI naming as a new idea).
 * `source` is `ai` for the model's name, `heuristic` when the model couldn't answer (no login, a timeout, a bad reply)
 * and the name is the description's first words: the apps say so and let you edit it. Nothing is saved.
 */
export interface IdeaNameSuggestion {
  name: string;
  source: 'ai' | 'heuristic';
}
