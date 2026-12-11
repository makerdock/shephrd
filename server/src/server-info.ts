import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RequestHandler } from 'express';
import type { ApiCompat, ServerInfo } from '@shephrd/shared';
import { config } from './config.ts';
import { hostFingerprint, hostWarning, otherServers } from './host-servers.ts';

/**
 * Server identity (`GET /api/server`, `LanPairResponse.server`): which Shephrd server this is, so a client holding
 * several connections can tell them apart. `id` is a random UUID made once and kept in `<dataDir>/server-id` (0600), so
 * a connection survives the box's IP changing. `name` is `SHEPHRD_SERVER_NAME`, else the hostname. `version` is the root
 * `package.json` version plus semver build metadata from git, `0.1.0+1312.abc1234` (`computeVersion`): the commit count
 * rises with every commit on main, so every update raises it, and a restart of one commit reports the same string. Without
 * usable git (a tarball, a shallow clone whose count would be wrong) it is the plain package version. `herdrVersion` comes from `herdr --version`,
 * asked once in the background with a short timeout and cached; null when herdr is missing. Nothing here blocks startup.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** When to raise these: `ApiCompat`. The app's side is `AppCompat` (mac/…/Store/VersionMismatch.swift). */
export const API_COMPAT: ApiCompat = { level: 1, minApp: 1 };

const ID_FILE = 'server-id';
const HERDR_TIMEOUT_MS = 3000;

/** The id in `<dataDir>/server-id`, made (a random UUID) the first time. A file that doesn't hold a UUID is replaced. */
export function loadServerId(dataDir: string): string {
  const file = path.join(dataDir, ID_FILE);
  try {
    const id = fs.readFileSync(file, 'utf8').trim().toLowerCase();
    if (UUID.test(id)) return id;
  } catch {}
  const id = crypto.randomUUID();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, id + '\n', { mode: 0o600 });
  return id;
}

/** `SHEPHRD_SERVER_NAME` (trimmed, at most 64 characters), else the hostname. */
export function serverName(env: NodeJS.ProcessEnv = process.env, hostname = os.hostname()): string {
  const name = env.SHEPHRD_SERVER_NAME?.trim().slice(0, 64);
  return name || hostname;
}

/** `herdr 0.9.5` → `0.9.5`; anything else as printed (first line); null for nothing. */
export function parseHerdrVersion(out: string): string | null {
  const line = out.trim().split('\n')[0]?.trim() ?? '';
  if (!line) return null;
  return line.replace(/^herdr\s+/i, '') || null;
}

function askHerdrVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('herdr', ['--version'], { timeout: HERDR_TIMEOUT_MS }, (err, stdout) =>
      resolve(err ? null : parseHerdrVersion(String(stdout))),
    );
  });
}

/** What git says about the checkout: the commit count of HEAD and its short SHA. */
export interface GitBuild {
  count: number;
  sha: string;
}

/**
 * `0.1.0` + `{count: 1312, sha: 'abc1234'}` → `0.1.0+1312.abc1234`. Semver build metadata: the leading
 * `major.minor.patch` still parses, and the count orders builds (compare it as a number, not as text). No git info → `pkgVersion`.
 */
export function computeVersion(pkgVersion: string, git: GitBuild | null): string {
  if (!git || !Number.isInteger(git.count) || git.count < 1 || !/^[0-9a-f]{4,40}$/.test(git.sha)) return pkgVersion;
  return `${pkgVersion.split('+')[0]}+${git.count}.${git.sha}`;
}

/** The build number of a `computeVersion` string, null for a plain version. */
export function buildNumber(version: string): number | null {
  const m = /\+(\d+)\.[0-9a-f]+$/.exec(version);
  return m ? Number(m[1]) : null;
}

/** Commit count and short SHA of HEAD in `root`; null without git, outside a repository, or in a shallow clone (its count is not monotonic). Never throws. */
export function readGitBuild(root: string): GitBuild | null {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, timeout: HERDR_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  try {
    if (git('rev-parse', '--is-shallow-repository') !== 'false') return null;
    const count = Number(git('rev-list', '--count', 'HEAD'));
    const sha = git('rev-parse', '--short=7', 'HEAD');
    return { count, sha };
  } catch {
    return null;
  }
}

function packageVersion(root: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The version this checkout reports: package version + git build. Read once, when the server starts (an update restarts it). */
export function checkoutVersion(root = path.resolve(import.meta.dirname, '../..')): string {
  return computeVersion(packageVersion(root), readGitBuild(root));
}

export class ServerIdentity {
  readonly id: string;
  private readonly base: Omit<ServerInfo, 'id' | 'herdrVersion'>;
  private herdr: string | null = null;
  private readonly warn: (selfId: string) => string | null;
  /** The background `herdr --version`; `info()` waits for it, `current()` doesn't. */
  private readonly herdrAsked: Promise<void>;

  constructor(opts: {
    dataDir: string;
    env?: NodeJS.ProcessEnv;
    hostname?: string;
    version?: string;
    /** How the herdr version is asked (tests stub it). */
    herdrVersion?: () => Promise<string | null>;
    /** The warning about another server on this host (host-servers.ts); tests stub it. */
    hostWarning?: (selfId: string) => string | null;
    /** Contents of /etc/machine-id for `hostId` (tests stub it). */
    machineId?: () => string | null;
  }) {
    const hostname = opts.hostname ?? os.hostname();
    this.id = loadServerId(opts.dataDir);
    this.base = {
      name: serverName(opts.env ?? process.env, hostname),
      hostname,
      os: process.platform,
      version: opts.version ?? checkoutVersion(),
      hostId: hostFingerprint(hostname, opts.machineId),
    };
    this.warn = opts.hostWarning ?? ((id) => hostWarning(otherServers(id)));
    this.herdrAsked = (opts.herdrVersion ?? askHerdrVersion)()
      .then((v) => void (this.herdr = v))
      .catch(() => {});
  }

  get name(): string {
    return this.base.name;
  }

  /** Right now: `herdrVersion` is null until herdr has answered. */
  current(): ServerInfo {
    const warning = this.warn(this.id);
    return { id: this.id, ...this.base, herdrVersion: this.herdr, api: API_COMPAT, ...(warning ? { hostWarning: warning } : {}) };
  }

  /** After herdr has answered (or timed out). */
  async info(): Promise<ServerInfo> {
    await this.herdrAsked;
    return this.current();
  }
}

let shared: ServerIdentity | null = null;

/** The server's one identity, made on first use (in `config.dataDir`). */
export function serverIdentity(): ServerIdentity {
  return (shared ??= new ServerIdentity({ dataDir: config.dataDir }));
}

/** `GET /api/server`: the identity, once herdr has answered (at most its timeout). */
export function serverRoute(identity: ServerIdentity): RequestHandler {
  return (_req, res, next) => {
    identity.info().then((info) => res.json(info), next);
  };
}
