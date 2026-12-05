import fs from 'node:fs';
import path from 'node:path';
import { isDeniedSkill } from '../cloud/prework.ts';
import { readRegistry } from './registry.ts';
import { skillsPaths, type SkillsPaths } from './paths.ts';
import { storeDir, verifyStore } from './store.ts';
import { execFileSync } from 'node:child_process';

/**
 * What a cloud box gets from the registry (T5 consumes it): each enabled, `cloud: true` skill that `DENIED_SKILLS`
 * does not rule out, whose store folder still matches its reviewed hash. A skill from a GitHub repo is a pin the box
 * fetches itself; any other is a tarball of the store folder.
 */
export type CloudSkillSpec = { name: string; repo: string; ref: string; treeSha?: string; path: string } | { name: string; hash: string; tarPath: string };

function tarOf(paths: SkillsPaths, hash: string): string {
  const file = path.join(paths.tars, `${hash}.tar`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(paths.tars, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    execFileSync('tar', ['-cf', tmp, '-C', storeDir(paths.store, hash), '.']);
    fs.renameSync(tmp, file);
  }
  return file;
}

export function enabledCloudSkills(paths: SkillsPaths = skillsPaths()): CloudSkillSpec[] {
  const out: CloudSkillSpec[] = [];
  for (const s of readRegistry(paths.registry)) {
    if (s.state !== 'enabled' || !s.cloud || isDeniedSkill(s.name)) continue;
    if (s.reviewedHash !== s.hash || !verifyStore(paths.store, s.hash)) continue;
    if ((s.source.kind === 'skills.sh' || s.source.kind === 'github') && s.source.repo) {
      out.push({ name: s.name, repo: s.source.repo, ref: s.source.ref, ...(s.source.treeSha ? { treeSha: s.source.treeSha } : {}), path: s.source.path });
    } else {
      out.push({ name: s.name, hash: s.hash, tarPath: tarOf(paths, s.hash) });
    }
  }
  return out;
}
