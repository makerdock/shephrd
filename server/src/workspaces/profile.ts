import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PaAgent, WorkspaceProfile, WorkspaceSync } from '@shephrd/shared';
import { config } from '../config.ts';
import { SEARCH_PATH, execPrompt } from '../pa/acpx.ts';
import { backgroundHarness } from '../pa/settings.ts';
import { headOf, syncRepo } from './sync.ts';

/**
 * The Workspace profiler: when a Workspace first appears, an agent reads its code in the background and finds the
 * project's name, a one-line description and its logo, so the rail and sidebar show the project rather than a herdr
 * label and initials. It never blocks a refresh: profiles run one at a time, off the snapshot path, and the Workspace
 * simply looks plain until its profile is `ready`.
 *
 * The agent is a one-shot `acpx <agent> exec` in the repo with read-only tools (`AcpxTarget.readOnly`): it can list,
 * search and read files, nothing else. The GitHub repo comes from `git remote`, not the model. Profiles are keyed by
 * root path and kept in `<dataDir>/workspaces/profiles.json`, so each repo is profiled once, not on every restart;
 * the chosen logo is copied into `<dataDir>/workspaces/logos/`, so serving it never reads the repo.
 *
 * When the app starts (`refreshAll`), every checkout is first synced with its remote (`sync.ts`: fetched, and
 * fast-forwarded when safe), and read again only when its HEAD is no longer the commit its profile was read at.
 * Until then the Workspace keeps showing its old profile.
 */

const TIMEOUT_SECONDS = 180;
/** `refreshAll` syncs a root at most this often: the server's own start and the app opening right after are one refresh. */
const REFRESH_MS = 10 * 60_000;
const MAX_LOGO_BYTES = 1024 * 1024;
const LOGO_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
};
/** The cheapest model that explores well; Codex runs on its default. */
const MODEL: Record<PaAgent, string | null> = { claude: 'haiku', codex: null };

const SYSTEM_PROMPT =
  'You profile a code repository for a dashboard. You only read files, and you finish with one JSON object: no prose, no code fence.';

function instructions(github: string | null): string {
  return [
    'The code repository to profile is your current working directory. Explore it with your read-only tools:',
    'list the top level, then read what names the project (README, package.json, Cargo.toml, pyproject.toml, app configs, web manifests).',
    github ? `Its GitHub repo is ${github}.` : '',
    'Find:',
    '- "name": the product or project name as its authors write it for people ("Shephrd", not "shephrd"). Prefer the README title or app display name over a package id.',
    '- "description": one plain line on what it is, at most 80 characters, or null.',
    '- "logo": the repo-relative path of the image that best serves as its square brand mark: a logo, app icon or favicon (svg or png preferred, the largest square one).',
    '  Never a screenshot, banner, diagram, badge, or an image from a dependency. Skip node_modules, vendor, dist, build, .next and other generated folders.',
    '  null when there is no such image.',
    'Reply with JSON only, in exactly this shape:',
    '{"name": string, "description": string | null, "logo": string | null}',
  ]
    .filter(Boolean)
    .join('\n');
}

interface Reply {
  name: string | null;
  description: string | null;
  logo: string | null;
}

/** The agent's reply, or undefined when it isn't the JSON asked for. */
export function readReply(reply: string): Reply | undefined {
  // The object is flat, so its opening brace is the reply's last one; anything before it is the agent thinking aloud.
  const start = reply.lastIndexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  return { name: str(r.name, 60), description: str(r.description, 140), logo: str(r.logo, 400) };
}

/** `owner/repo` from a GitHub remote URL (ssh, https or git), or null. */
export function gitHubRepo(url: string): string | null {
  const m = /github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function git(root: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, ...args], { timeout: 5000, env: { ...process.env, PATH: SEARCH_PATH } }, (err, stdout) =>
      resolve(err ? null : stdout.trim()),
    );
  });
}

/** The GitHub repo of `origin`, or of the first remote on GitHub. */
async function remoteRepo(root: string): Promise<string | null> {
  const origin = await git(root, ['remote', 'get-url', 'origin']);
  if (origin && gitHubRepo(origin)) return gitHubRepo(origin);
  const all = (await git(root, ['remote', '-v'])) ?? '';
  for (const line of all.split('\n')) {
    const repo = gitHubRepo(line.split(/\s+/)[1] ?? '');
    if (repo) return repo;
  }
  return null;
}

/** What is kept per root. `logo` is a file name in the logos directory. */
interface Stored {
  state: 'ready' | 'failed';
  name: string | null;
  description: string | null;
  github: string | null;
  logo: string | null;
  profiledAt: number;
  /** HEAD when it was profiled; null outside git. */
  sha: string | null;
  sync: WorkspaceSync | null;
  error?: string;
}

export class WorkspaceProfiler {
  private readonly dir = path.join(config.dataDir, 'workspaces');
  private readonly file = path.join(this.dir, 'profiles.json');
  private readonly logos = path.join(this.dir, 'logos');
  private stored: Record<string, Stored>;
  /** Roots with a refresh queued or running, and what it is doing. */
  private jobs = new Map<string, 'syncing' | 'profiling'>();
  /** When `refresh` last started per root, to throttle `refreshAll`. */
  private refreshedAt = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly onChange: () => void;
  private readonly canPull: (root: string) => boolean;

  /** `canPull(root)` is asked right before a fast-forward: false while an agent works in that checkout. */
  constructor(onChange: () => void, canPull: (root: string) => boolean) {
    this.onChange = onChange;
    this.canPull = canPull;
    fs.mkdirSync(this.logos, { recursive: true });
    try {
      this.stored = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, Stored>;
    } catch {
      this.stored = {}; // missing or torn: profile again
    }
  }

  /** On every snapshot: a root seen for the first time is refreshed. */
  observe(roots: (string | null)[]) {
    for (const root of roots) {
      if (root && profilable(root) && !this.jobs.has(root) && !this.stored[root]) this.refresh(root);
    }
  }

  /** When the app starts: sync every root with its remote and re-profile what moved. At most once per `REFRESH_MS`. */
  refreshAll(roots: (string | null)[]) {
    for (const root of roots) {
      if (!root || !profilable(root) || this.jobs.has(root)) continue;
      if (Date.now() - (this.refreshedAt.get(root) ?? 0) > REFRESH_MS) this.refresh(root);
    }
  }

  /** The profile shown for a Workspace on `root`. While it refreshes, the previous one stays up. */
  profile(workspaceId: string, root: string | null): WorkspaceProfile | undefined {
    if (!root || !profilable(root)) return undefined;
    const job = this.jobs.get(root);
    const s = this.stored[root];
    if (!s && !job) return undefined;
    return {
      state: job ?? s!.state,
      name: s?.name ?? null,
      description: s?.description ?? null,
      github: s?.github ?? null,
      logoUrl: s?.logo ? `/api/workspaces/${encodeURIComponent(workspaceId)}/logo?v=${s.profiledAt}` : null,
      sha: s?.sha ?? null,
      sync: s?.sync ?? null,
    };
  }

  /** The logo file for `root` and its content type, or null. */
  logo(root: string | null): { file: string; type: string } | null {
    const name = root ? this.stored[root]?.logo : null;
    if (!name) return null;
    const type = LOGO_TYPES[path.extname(name).toLowerCase()];
    const file = path.join(this.logos, name);
    return type && fs.existsSync(file) ? { file, type } : null;
  }

  /**
   * Sync `root`, then profile it only when its HEAD differs from the sha its profile was read at. A failed profile
   * keeps no sha, so it is read again on the next refresh. Queued behind other roots.
   */
  private refresh(root: string) {
    this.jobs.set(root, 'syncing');
    this.refreshedAt.set(root, Date.now());
    const run = this.queue.then(async () => {
      let sync = this.stored[root]?.sync ?? null;
      try {
        if (fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) sync = (await syncRepo(root, () => this.canPull(root))) ?? null;
      } catch (err) {
        console.error(`[sync] ${root}:`, (err as Error).message);
      }
      if (sync?.pulled) console.log(`[sync] ${root}: fast-forwarded ${sync.pulled} commit(s) to ${sync.head.slice(0, 7)}`);
      const head = sync?.head ?? (await headOf(root));
      const s = this.stored[root];
      if (s) {
        this.stored[root] = { ...s, sync };
        this.save();
      }
      if (!s || s.sha !== head) {
        this.jobs.set(root, 'profiling');
        this.onChange();
        try {
          this.stored[root] = { ...(await this.run(root)), sha: head, sync };
        } catch (err) {
          console.error(`[profile] ${root}:`, (err as Error).message);
          // A failed re-profile keeps what the last good one found, at its old sha, so the next start tries again.
          if (s?.state !== 'ready') {
            this.stored[root] = { state: 'failed', name: null, description: null, github: null, logo: null, profiledAt: Date.now(), sha: null, sync, error: (err as Error).message };
          }
        }
        this.save();
      }
      this.jobs.delete(root);
      this.onChange();
    });
    this.queue = run.catch(() => {});
  }

  private async run(root: string): Promise<Stored> {
    if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("the Workspace's root is not a directory");
    const github = await remoteRepo(root);
    const agent = backgroundHarness();
    // In the repo itself, so the agent explores it like any other; exec keeps no session there.
    const reply = await execPrompt(
      {
        agent,
        cwd: root,
        model: MODEL[agent],
        systemPrompt: SYSTEM_PROMPT,
        ttlSeconds: 1,
        timeoutSeconds: TIMEOUT_SECONDS,
        mcpConfig: null,
        readOnly: true,
      },
      instructions(github),
    );
    const found = readReply(reply);
    if (!found) throw new Error("the agent's reply wasn't the JSON asked for");
    const logo = (found.logo && this.copyLogo(root, found.logo)) || (github && (await this.orgAvatar(root, github))) || null;
    return { state: 'ready', name: found.name, description: found.description, github, logo, profiledAt: Date.now(), sha: null, sync: null };
  }

  /** Copy the repo's logo into the logos directory. Only an image file inside `root` qualifies. */
  private copyLogo(root: string, rel: string): string | null {
    const ext = path.extname(rel).toLowerCase();
    if (!LOGO_TYPES[ext]) return null;
    try {
      const real = fs.realpathSync(path.resolve(root, rel));
      const realRoot = fs.realpathSync(root);
      if (!real.startsWith(realRoot + path.sep)) return null;
      const st = fs.statSync(real);
      if (!st.isFile() || st.size === 0 || st.size > MAX_LOGO_BYTES) return null;
      const name = `${key(root)}${ext}`;
      this.dropLogos(root);
      fs.copyFileSync(real, path.join(this.logos, name));
      return name;
    } catch {
      return null;
    }
  }

  /** No logo in the repo: an organisation's GitHub avatar is its logo. A person's avatar is not, so it is skipped. */
  private async orgAvatar(root: string, github: string): Promise<string | null> {
    const owner = github.split('/')[0]!;
    try {
      const user = await fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'shephrd' },
        signal: AbortSignal.timeout(8000),
      });
      if (!user.ok) return null;
      const info = (await user.json()) as { type?: string; avatar_url?: string };
      if (info.type !== 'Organization' || !info.avatar_url) return null;
      const img = await fetch(`${info.avatar_url}${info.avatar_url.includes('?') ? '&' : '?'}s=128`, { signal: AbortSignal.timeout(8000) });
      const type = img.headers.get('content-type') ?? '';
      const ext = Object.entries(LOGO_TYPES).find(([, t]) => type.startsWith(t))?.[0];
      if (!img.ok || !ext || ext === '.svg') return null;
      const bytes = Buffer.from(await img.arrayBuffer());
      if (bytes.length > MAX_LOGO_BYTES) return null;
      const name = `${key(root)}${ext}`;
      this.dropLogos(root);
      fs.writeFileSync(path.join(this.logos, name), bytes);
      return name;
    } catch {
      return null; // offline or rate-limited: initials it is
    }
  }

  private dropLogos(root: string) {
    const k = key(root);
    for (const f of fs.readdirSync(this.logos)) if (f.startsWith(`${k}.`)) fs.rmSync(path.join(this.logos, f), { force: true });
  }

  private save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.stored, null, 2)}\n`);
    fs.renameSync(tmp, this.file);
  }
}

const key = (root: string) => createHash('sha1').update(root).digest('hex').slice(0, 16);

/** The home directory or the filesystem root is where a shell starts, not a project. */
function profilable(root: string): boolean {
  const r = path.resolve(root);
  return r !== path.parse(r).root && r !== os.homedir();
}
