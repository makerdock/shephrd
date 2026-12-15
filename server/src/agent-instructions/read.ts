import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentCapabilities,
  AgentInstructions,
  AgentSkillContent,
  AgentSkillEntry,
  AgentSkillList,
  AgentSkillSource,
  BriefSection,
  CapabilityScope,
  InstructionFile,
  Workspace,
} from '@shephrd/shared';
import { readPlaybookView } from '../playbook/store.ts';
import { capabilityInventory, capabilitySkillFolders, type SkillFolder } from '../capabilities/inventory.ts';
import { getPolicy, resolve as resolvePolicy } from '../capabilities/policy.ts';
import { configuredCapabilities, getAgentCapabilities } from '../capabilities/status.ts';
import { descriptionOf } from '../skills/project-scan.ts';
import { liveOf, readSkill } from '../taught-skills/store.ts';
import { taughtSkillList } from '../taught-skills/routes.ts';
import { OUTCOME_BRIEF, outcomeFooter } from '../workspace-agent/outcomes.ts';
import { briefFor } from '../workspace-agent/sessions.ts';

/**
 * What a Workspace's agents are told, for the header's ⋯ menu (read-only): the repo's AGENTS.md / CLAUDE.md files, the
 * playbook, and the fixed Session brief. Files come from the Workspace's own checkout only: each is a regular file whose
 * real path stays inside the real root (a symlink out is skipped), read up to `FILE_MAX` bytes.
 */

export const FILE_MAX = 64 * 1024;
export const FILES_MAX = 40;
const NAMES = new Set(['AGENTS.md', 'CLAUDE.md']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.build', 'dist', 'build', 'target', 'vendor', 'Pods', '.next']);
/** Claude Code's own worktrees: full checkouts of the same repo. */
const WORKTREES = '.claude/worktrees';
const MAX_DEPTH = 5;
const MAX_VISITED = 4000;

function realRootOf(ws: Workspace): string | null {
  if (!ws.root) return null;
  try {
    return fs.realpathSync(ws.root);
  } catch {
    return null;
  }
}

const inside = (root: string, p: string) => p === root || p.startsWith(root + path.sep);

/** Reads at most `FILE_MAX` bytes of a regular file inside `root`; null for anything else (a symlink out, a directory). */
function readInside(root: string, abs: string, max = FILE_MAX): { content: string; bytes: number; truncated: boolean } | null {
  try {
    if (!inside(root, fs.realpathSync(abs))) return null;
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, max));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return { content: buf.subarray(0, n).toString('utf8'), bytes: st.size, truncated: st.size > max };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Root files first, then nested ones by path. Never descends into a symlinked folder or another checkout (a folder with
 * its own `.git`: a worktree, such as Claude Code's under `.claude/worktrees`, a submodule, a clone). The walk goes level
 * by level, so a limit drops the deepest files first; `capped` says a limit was hit and there may be more.
 */
export function findInstructionFiles(root: string, maxVisited = MAX_VISITED): { files: InstructionFile[]; capped: boolean } {
  const found: string[] = [];
  let visited = 0;
  let capped = false;
  const queue: { rel: string; depth: number }[] = [{ rel: '', depth: 0 }];
  for (let i = 0; i < queue.length && !capped; i++) {
    const { rel, depth } = queue[i]!;
    if (visited > maxVisited) {
      capped = true;
      break;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    visited += entries.length;
    if (rel && entries.some((e) => e.name === '.git')) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() && !e.isSymbolicLink()) {
        if (depth < MAX_DEPTH && !SKIP_DIRS.has(e.name) && r !== WORKTREES) queue.push({ rel: r, depth: depth + 1 });
      } else if (NAMES.has(e.name) && (e.isFile() || e.isSymbolicLink())) {
        if (found.length >= FILES_MAX) capped = true;
        else found.push(r);
      }
    }
  }
  const files: InstructionFile[] = [];
  for (const rel of found) {
    const got = readInside(root, path.join(root, rel));
    if (got) files.push({ path: rel, name: path.basename(rel), nested: rel.includes('/'), ...got });
  }
  files.sort((a, b) => Number(a.nested) - Number(b.nested) || a.path.localeCompare(b.path));
  return { files, capped };
}

/** The fixed text every Session gets (`briefFor`, the footer), by kind and outcome. */
export function briefSections(): BriefSection[] {
  const section = (id: string, title: string, text: string): BriefSection => ({ id, title, text });
  return [
    section('feature', 'Feature Session', briefFor('feature')),
    section('bug', 'Bug-fix Session', briefFor('bug')),
    ...(Object.keys(OUTCOME_BRIEF) as (keyof typeof OUTCOME_BRIEF)[]).map((o) =>
      section(o, `${o[0]!.toUpperCase()}${o.slice(1)} Session`, briefFor('feature', o)),
    ),
    section('footer', 'Footer, every Session', outcomeFooter('pr').replace(/^\s*---\s*/, '').trim()),
  ];
}

export function agentInstructions(ws: Workspace): AgentInstructions {
  const root = realRootOf(ws);
  const found = root ? findInstructionFiles(root) : { files: [], capped: false };
  const view = readPlaybookView(ws.id);
  return {
    workspaceId: ws.id,
    hasRepo: root !== null,
    files: found.files,
    filesCapped: found.capped,
    playbook: { global: view.global, workspace: view.workspace, effective: view.effective },
    brief: briefSections(),
  };
}

/** What the Workspace agent has: its live report when it has made one, else what Shephrd resolves from config. Both feed the header chip. */
export function workspaceAgentCapabilities(ws: Workspace): AgentCapabilities {
  const pane = `workspace-agent:${ws.id}`;
  const live = getAgentCapabilities(pane);
  if (live) return live;
  const inventory = capabilityInventory({ projectDirs: ws.root ? [ws.root] : [] });
  return configuredCapabilities(pane, ws.id, 'claude', inventory, resolvePolicy(getPolicy(ws.id), inventory, 'workspace-agent'));
}

const SKILL_HEAD = 8 * 1024;

/**
 * Reads a skill's SKILL.md: a regular file inside the skill's own real folder. A user or plugin skill's folder may be a
 * link to anywhere (the registry links its store into `~/.claude/skills`). A project skill comes from a repo nobody
 * vetted, so its folder must stay inside that checkout. Null otherwise.
 */
function readSkillFile(folder: SkillFolder, max: number): { content: string; bytes: number; truncated: boolean } | null {
  try {
    const real = fs.realpathSync(folder.dir);
    // `base` is `<checkout>/.claude/skills`.
    if (folder.scope === 'project' && !inside(fs.realpathSync(path.dirname(path.dirname(folder.base))), real)) return null;
    return readInside(real, path.join(real, 'SKILL.md'), max);
  } catch {
    return null;
  }
}

const sourceOf = (scope: CapabilityScope): AgentSkillSource => (scope === 'project' ? 'project' : scope === 'plugin' ? 'plugin' : 'user');

/**
 * Every skill the Workspace agent has, exactly the set its Agent tools chip counts (the enabled skills of
 * `workspaceAgentCapabilities`), each labelled by where it comes from, plus the skills taught in chat. A skill with no
 * folder Shephrd can read (one the SDK bundles) is `builtin`, listed without a SKILL.md.
 */
export function agentSkills(ws: Workspace): AgentSkillList {
  const caps = workspaceAgentCapabilities(ws);
  const folders = capabilitySkillFolders({ projectDirs: ws.root ? [ws.root] : [] });
  const skills: AgentSkillEntry[] = [];
  for (const s of caps.skills) {
    if (!s.enabled) continue;
    const folder = folders.get(s.name);
    if (!folder) {
      skills.push({ name: s.name, description: '', source: s.name.includes(':') || s.scope === 'plugin' ? 'plugin' : 'builtin', location: s.name.includes(':') ? 'Plugin' : 'Built in' });
      continue;
    }
    const head = readSkillFile(folder, SKILL_HEAD);
    const where = folder.scope === 'plugin' ? `Plugin · ${s.name.split(':')[0]}` : folder.scope === 'project' ? `${path.relative(ws.root ?? '', folder.dir)}` : `~/.claude/skills/${path.basename(folder.dir)}`;
    skills.push({ name: s.name, description: head ? descriptionOf(head.content) : '', source: sourceOf(folder.scope), location: where });
  }
  const chipCount = skills.length;
  for (const t of taughtSkillList(ws.id)) {
    skills.push({ name: t.name, description: t.description, source: 'taught', location: `Taught · ${t.scope}` });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  return { workspaceId: ws.id, hasRepo: realRootOf(ws) !== null, skills, chipCount };
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** A skill's SKILL.md; null when there is no such skill, no folder to read it from, or the name is not one. */
export function agentSkillContent(ws: Workspace, source: AgentSkillSource, name: string): AgentSkillContent | null {
  if (!NAME_RE.test(name)) return null;
  if (source === 'taught') {
    const found = readSkill(ws.id, name);
    const live = found ? liveOf(found.versions) : null;
    if (!found || !live) return null;
    const text = `---\nname: ${found.name}\ndescription: ${live.description}\n---\n\n${live.body}`;
    return { name, source, location: `Taught · ${found.scope === '' ? 'owner' : 'workspace'}`, content: text.slice(0, FILE_MAX), truncated: text.length > FILE_MAX };
  }
  // Only a skill the chip counts, and only where `readSkillFile` allows.
  const entry = agentSkills(ws).skills.find((e) => e.name === name && e.source === source);
  const folder = capabilitySkillFolders({ projectDirs: ws.root ? [ws.root] : [] }).get(name);
  if (!entry || !folder) return null;
  const got = readSkillFile(folder, FILE_MAX);
  return got ? { name, source, location: entry.location, content: got.content, truncated: got.truncated } : null;
}
