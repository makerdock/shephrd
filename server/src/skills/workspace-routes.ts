import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { ProjectSkill, Workspace, WorkspaceSkills } from '@shephrd/shared';
import { getPolicy } from '../capabilities/policy.ts';
import type { Fleet } from '../fleet.ts';
import { DIRS, scanProjectSkills } from './project-scan.ts';
import { userSkills } from './user.ts';

/**
 * Per-Workspace skills (docs/API.md "Skills"), mounted on the API router at `/api`, never under `/mcp`:
 * `GET /workspaces/:id/skills` (also on the phone allowlist) and `POST /workspaces/:id/skills/rescan` (localhost). The
 * scan is cached per Workspace root by the mtimes of the skill folders, their entries and `skills-lock.json`.
 */

export type WorkspaceSkillsFleet = Pick<Fleet, 'state'>;

interface Cached {
  stamp: string;
  skills: ProjectSkill[];
  scannedAt: number;
}
const cache = new Map<string, Cached>();

export function clearSkillScanCache(): void {
  cache.clear();
}

function stampOf(root: string): string {
  const parts: string[] = [];
  const m = (p: string) => {
    try {
      return String(fs.lstatSync(p).mtimeMs);
    } catch {
      return '-';
    }
  };
  parts.push(m(path.join(root, 'skills-lock.json')), m(path.join(root, '.git', 'index')));
  for (const { dir } of DIRS) {
    const base = path.join(root, dir);
    parts.push(m(base));
    try {
      for (const e of fs.readdirSync(base).slice(0, 500)) parts.push(e, m(path.join(base, e)), m(path.join(base, e, 'SKILL.md')));
    } catch {
      /* no such folder */
    }
  }
  return parts.join('|');
}

export async function workspaceSkills(ws: Workspace, rescan = false): Promise<WorkspaceSkills> {
  let project: ProjectSkill[] = [];
  let scannedAt = Date.now();
  if (ws.root) {
    const stamp = stampOf(ws.root);
    const hit = cache.get(ws.root);
    if (hit && !rescan && hit.stamp === stamp) {
      project = hit.skills;
      scannedAt = hit.scannedAt;
    } else {
      project = (await scanProjectSkills(ws.root)).skills;
      cache.set(ws.root, { stamp, skills: project, scannedAt });
    }
  }
  const deny = new Set(getPolicy(ws.id).skills.deny);
  const user = userSkills().map((s) => ({ id: s.id, name: s.name, hidden: deny.has(s.name) }));
  const userNames = new Set(user.map((u) => u.name));
  const collisions = project.filter((p) => userNames.has(p.name)).map((p) => p.name);
  return {
    project: project.map((p) => ({ ...p, collidesWithUser: userNames.has(p.name) })),
    user,
    collisions,
    scannedAt,
  };
}

export function workspaceSkillsRouter(fleet: WorkspaceSkillsFleet) {
  const r = express.Router();
  const handler = (rescan: boolean) => async (req: express.Request, res: express.Response) => {
    const ws = fleet.state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    try {
      res.json(await workspaceSkills(ws, rescan));
    } catch {
      res.status(500).json({ error: 'could not read this Workspace’s skills' });
    }
  };
  r.get('/workspaces/:id/skills', handler(false));
  r.post('/workspaces/:id/skills/rescan', handler(true));
  return r;
}
