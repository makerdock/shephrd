import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentInstructions,
  AgentSkillContent,
  AgentSkillEntry,
  AgentSkillList,
  AgentSkillSource,
  BriefSection,
  InstructionFile,
  Workspace,
} from '@shephrd/shared';
import { readPlaybookView } from '../playbook/store.ts';
import { DIRS, scanProjectSkills } from '../skills/project-scan.ts';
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
function readInside(root: string, abs: string): { content: string; bytes: number; truncated: boolean } | null {
  try {
    if (!inside(root, fs.realpathSync(abs))) return null;
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, FILE_MAX));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return { content: buf.subarray(0, n).toString('utf8'), bytes: st.size, truncated: st.size > FILE_MAX };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Root files first, then nested ones by path. Never descends into a symlinked folder. */
export function findInstructionFiles(root: string): { files: InstructionFile[]; capped: boolean } {
  const found: string[] = [];
  let visited = 0;
  let capped = false;
  const walk = (rel: string, depth: number) => {
    if (capped || visited > MAX_VISITED) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      visited++;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() && !e.isSymbolicLink()) {
        if (depth < MAX_DEPTH && !SKIP_DIRS.has(e.name)) walk(r, depth + 1);
      } else if (NAMES.has(e.name) && (e.isFile() || e.isSymbolicLink())) {
        if (found.length >= FILES_MAX) capped = true;
        else found.push(r);
      }
    }
  };
  walk('', 0);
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

export async function agentSkills(ws: Workspace): Promise<AgentSkillList> {
  const root = realRootOf(ws);
  const skills: AgentSkillEntry[] = [];
  if (root) {
    for (const s of (await scanProjectSkills(root)).skills) {
      skills.push({ name: s.name, description: s.description, source: 'project', location: s.dirs[0]?.dir ? `${s.dirs[0].dir}/${s.name}` : s.name });
    }
  }
  for (const t of taughtSkillList(ws.id)) {
    skills.push({ name: t.name, description: t.description, source: 'taught', location: `Taught · ${t.scope}` });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  return { workspaceId: ws.id, hasRepo: root !== null, skills };
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A skill's SKILL.md; null when there is no such skill (or the name is not one). */
export function agentSkillContent(ws: Workspace, source: AgentSkillSource, name: string): AgentSkillContent | null {
  if (!NAME_RE.test(name)) return null;
  if (source === 'taught') {
    const found = readSkill(ws.id, name);
    const live = found ? liveOf(found.versions) : null;
    if (!found || !live) return null;
    const text = `---\nname: ${found.name}\ndescription: ${live.description}\n---\n\n${live.body}`;
    return { name, source, location: `Taught · ${found.scope === '' ? 'owner' : 'workspace'}`, content: text.slice(0, FILE_MAX), truncated: text.length > FILE_MAX };
  }
  const root = realRootOf(ws);
  if (!root) return null;
  for (const { dir } of DIRS) {
    const got = readInside(root, path.join(root, dir, name, 'SKILL.md'));
    if (got) return { name, source, location: `${dir}/${name}`, content: got.content, truncated: got.truncated };
  }
  return null;
}
