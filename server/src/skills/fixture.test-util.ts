import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { skillsPaths, type SkillsPaths } from './paths.ts';

/** A temp HOME + data dir and a local "GitHub": `<base>/<owner>/<repo>.git` bare repos (tests only). */
export interface Fixture {
  root: string;
  paths: SkillsPaths;
  base: string;
  /** Commit `files` (path → content, `!x` suffix on the path for an executable) as the repo's next commit; returns its SHA. */
  commit(repo: string, files: Record<string, string | { link: string }>, opts?: { exec?: string[] }): string;
  cleanup(): void;
}

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];

export function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skills-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const paths = skillsPaths(home, path.join(root, 'data'));
  const base = path.join(root, 'gh');
  const work = (repo: string) => path.join(root, 'work', repo.replace('/', '__'));
  return {
    root,
    paths,
    base: `file://${base}`,
    commit(repo, files, opts = {}) {
      const w = work(repo);
      const bare = path.join(base, `${repo}.git`);
      if (!fs.existsSync(w)) {
        fs.mkdirSync(w, { recursive: true });
        execFileSync('git', ['init', '-q', '-b', 'main', w]);
        fs.mkdirSync(path.dirname(bare), { recursive: true });
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
        execFileSync('git', ['-C', bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
        execFileSync('git', ['-C', w, 'remote', 'add', 'origin', bare]);
      }
      for (const e of fs.readdirSync(w)) if (e !== '.git') fs.rmSync(path.join(w, e), { recursive: true, force: true });
      for (const [p, c] of Object.entries(files)) {
        const f = path.join(w, p);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        if (typeof c === 'string') fs.writeFileSync(f, c, { mode: opts.exec?.includes(p) ? 0o755 : 0o644 });
        else fs.symlinkSync(c.link, f);
      }
      execFileSync('git', [...GIT, '-C', w, 'add', '-A']);
      execFileSync('git', [...GIT, '-C', w, 'commit', '-q', '--allow-empty', '-m', 'c']);
      execFileSync('git', ['-C', w, 'push', '-q', 'origin', 'HEAD:main']);
      return execFileSync('git', ['-C', w, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export const SKILL_MD = (name: string, extra = '') => `---\nname: ${name}\ndescription: A demo skill\n${extra}---\n# ${name}\nDo the thing.\n`;
