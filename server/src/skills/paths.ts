import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';

/** Every place the skills registry reads or writes. Injectable so tests run on a temp HOME and data dir. */
export interface SkillsPaths {
  home: string;
  dataDir: string;
  /** `<dataDir>/skills/store`: immutable, content-addressed (`<hash>/`). */
  store: string;
  /** `<dataDir>/skills/skills.json`. */
  registry: string;
  /** `<dataDir>/skills/links.json`: what Shephrd linked into the harness folders. */
  links: string;
  /** `<dataDir>/skills-audit.jsonl`. */
  audit: string;
  /** `<dataDir>/skills/tar`: tarballs for cloud boxes, by hash. */
  tars: string;
  /** User-level folders the enabled skills are materialized into. */
  targets: string[];
}

export function skillsPaths(home: string = os.homedir(), dataDir: string = config.dataDir): SkillsPaths {
  return {
    home,
    dataDir,
    store: path.join(dataDir, 'skills', 'store'),
    registry: path.join(dataDir, 'skills', 'skills.json'),
    links: path.join(dataDir, 'skills', 'links.json'),
    audit: path.join(dataDir, 'skills-audit.jsonl'),
    tars: path.join(dataDir, 'skills', 'tar'),
    // S1 (docs/plans/skills-spikes.md): OpenCode reads both of these, so it needs no folder of its own.
    targets: [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills')],
  };
}
