import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * The biggest folders the disk card names when free space is low: things a build or a simulator makes again, never
 * source. Shephrd only names them; it never deletes anything. Sized with `nice -n 20 du -sk` (one call, 2 min at most),
 * and only while the disk card is up, at most once per `DISK_SCAN_EVERY_MS`.
 *
 * - Xcode DerivedData, SwiftPM's cache, CoreSimulator's devices and caches;
 * - stale Session worktrees' build folders (`<dataDir>/worktrees/<repo>/<branch>/{mac/.build,mobile/build,…}`): a
 *   worktree no live herdr pane has as its folder.
 */

export const DISK_SCAN_EVERY_MS = 60 * 60_000;

export interface Regenerable {
  path: string;
  bytes: number;
  what: string;
}

const BUILD_DIRS = ['.build', 'mac/.build', 'mobile/build', 'mobile/DerivedData', 'node_modules', '.next', 'dist'];

/** The folders to size: fixed caches plus the build folders of worktrees no live pane is in. */
export function regenerableCandidates(home: string, dataDir: string, livePaneCwds: string[]): { path: string; what: string }[] {
  const out: { path: string; what: string }[] = [
    { path: path.join(home, 'Library/Developer/Xcode/DerivedData'), what: 'Xcode DerivedData' },
    { path: path.join(home, 'Library/Developer/CoreSimulator/Devices'), what: 'simulator data (delete devices with `xcrun simctl delete unavailable`)' },
    { path: path.join(home, 'Library/Developer/CoreSimulator/Caches'), what: 'simulator caches' },
    { path: path.join(home, 'Library/Caches/org.swift.swiftpm'), what: 'SwiftPM cache' },
  ];
  const root = path.join(dataDir, 'worktrees');
  const live = livePaneCwds.map((c) => path.resolve(c));
  let repos: string[] = [];
  try {
    repos = fs.readdirSync(root);
  } catch {
    return out.filter((c) => exists(c.path));
  }
  for (const repo of repos) {
    let branches: string[] = [];
    try {
      branches = fs.readdirSync(path.join(root, repo));
    } catch {
      continue;
    }
    for (const b of branches) {
      const wt = path.join(root, repo, b);
      // A pane working in it (or under it) means it isn't stale.
      if (live.some((c) => c === wt || c.startsWith(`${wt}${path.sep}`))) continue;
      for (const d of BUILD_DIRS) out.push({ path: path.join(wt, d), what: `stale worktree ${repo}/${b} build output` });
    }
  }
  return out.filter((c) => exists(c.path));
}

const exists = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** `du -sk` lines → bytes per path. */
export function parseDu(out: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const line of out.split('\n')) {
    const r = /^(\d+)\s+(.+)$/.exec(line.trim());
    if (r) m.set(r[2]!, Number(r[1]) * 1024);
  }
  return m;
}

/** Sizes the candidates, biggest first, at most `limit`. A slow or failed `du` gives what it printed. */
export async function biggestRegenerable(livePaneCwds: string[], dataDir: string, limit = 6, home = os.homedir()): Promise<Regenerable[]> {
  const cands = regenerableCandidates(home, dataDir, livePaneCwds);
  if (!cands.length) return [];
  let out = '';
  try {
    out = (await run('nice', ['-n', '20', 'du', '-sk', ...cands.map((c) => c.path)], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
  } catch (err) {
    // du exits 1 on an unreadable file and still prints the totals it has.
    out = (err as { stdout?: string }).stdout ?? '';
  }
  const sizes = parseDu(out);
  return cands
    .map((c) => ({ ...c, bytes: sizes.get(c.path) ?? 0 }))
    .filter((c) => c.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, limit);
}
