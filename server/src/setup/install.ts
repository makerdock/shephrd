import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { binDir, findBin, run } from './exec.ts';

/**
 * The installs behind the setup screen's buttons, into the user's home (`~/.local`): no sudo, no Homebrew. The same
 * tools, from the same sources, as deploy/vps/install.sh. Each throws with a line the user can read.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const INSTALL_MS = 10 * 60_000;

async function must(what: string, cmd: string, args: string[], signal: AbortSignal): Promise<void> {
  const r = await run(cmd, args, { timeoutMs: INSTALL_MS, signal });
  signal.throwIfAborted();
  if (r.code !== 0) throw new Error(`${what} failed${r.timedOut ? ' (timed out)' : ''}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 300)}`);
}

async function download(url: string, signal: AbortSignal): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(INSTALL_MS)]) }).catch(() => {
    signal.throwIfAborted();
    throw new Error(`Couldn't reach ${new URL(url).host}.`);
  });
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}.`);
  return Buffer.from(await res.arrayBuffer());
}

/** The release archive for this machine: `gh_2.106.0_linux_arm64.tar.gz`, `gh_2.106.0_macOS_arm64.zip`. */
export function ghAsset(version: string, platform: string = process.platform, arch: string = process.arch): string {
  const a = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[arch];
  if (!a || (platform !== 'darwin' && platform !== 'linux')) throw new Error(`GitHub's CLI has no build for ${platform} ${arch}.`);
  return platform === 'darwin' ? `gh_${version}_macOS_${a}.zip` : `gh_${version}_linux_${a}.tar.gz`;
}

/** `file`'s SHA-256 in a `checksums.txt` (`<hex>  <file>` lines). */
export function checksumOf(list: string, file: string): string | null {
  for (const line of list.split('\n')) {
    const [sum, name] = line.trim().split(/\s+/);
    if (name === file && /^[0-9a-f]{64}$/.test(sum ?? '')) return sum!;
  }
  return null;
}

/** GitHub's CLI: the latest release, its archive checked against the release's SHA-256 list. */
export async function installGh(signal: AbortSignal, into: string = binDir()): Promise<void> {
  const latest = await fetch('https://github.com/cli/cli/releases/latest', { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }).catch(() => {
    signal.throwIfAborted();
    throw new Error("Couldn't reach github.com.");
  });
  const version = /\/tag\/v(\d+\.\d+\.\d+)$/.exec(latest.headers.get('location') ?? '')?.[1];
  if (!version) throw new Error("Couldn't find the latest GitHub CLI release.");
  const asset = ghAsset(version);
  const base = `https://github.com/cli/cli/releases/download/v${version}`;
  const [archive, sums] = await Promise.all([download(`${base}/${asset}`, signal), download(`${base}/gh_${version}_checksums.txt`, signal)]);
  if (createHash('sha256').update(archive).digest('hex') !== checksumOf(sums.toString('utf8'), asset)) throw new Error("The GitHub CLI download didn't match its checksum, so it wasn't installed.");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-gh-'));
  try {
    const file = path.join(tmp, asset);
    fs.writeFileSync(file, archive);
    // macOS's tar (bsdtar) reads zip files too.
    await must('Unpacking the GitHub CLI', 'tar', ['-xf', file, '-C', tmp], signal);
    const bin = path.join(tmp, asset.replace(/\.(tar\.gz|zip)$/, ''), 'bin', 'gh');
    fs.mkdirSync(into, { recursive: true });
    const staged = path.join(into, `.gh-${process.pid}`);
    fs.copyFileSync(bin, staged);
    fs.chmodSync(staged, 0o755);
    fs.renameSync(staged, path.join(into, 'gh'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** npm packages into `~/.local` (their bins land in `~/.local/bin`). */
async function npmInstall(packages: string[], signal: AbortSignal): Promise<void> {
  const npm = findBin('npm');
  if (!npm) throw new Error("npm isn't on this server, so Shephrd can't install that.");
  await must(`Installing ${packages.join(' and ')}`, npm, ['install', '-g', '--prefix', path.dirname(binDir()), '--no-audit', '--no-fund', ...packages], signal);
}

/** acpx drives the Workspace agent and the small model calls on every harness (pa/acpx.ts), so it comes with the first. */
async function ensureAcpx(signal: AbortSignal): Promise<void> {
  if (!findBin('acpx')) await npmInstall(['acpx'], signal);
}

export async function installCodex(signal: AbortSignal): Promise<void> {
  await npmInstall(['@openai/codex'], signal);
  await ensureAcpx(signal);
  // The MCP server, skills and AGENTS.md section: without them a Session can't report back.
  await must('Adding Shephrd to Codex', 'bash', [path.join(REPO_ROOT, 'plugins/codex/install.sh')], signal);
}

/** Claude Code with its own installer (saved first, so a cut-off download never runs), then the Shephrd plugin. */
export async function installClaude(signal: AbortSignal): Promise<void> {
  const script = await download('https://claude.ai/install.sh', signal);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-claude-'));
  try {
    const file = path.join(tmp, 'install.sh');
    fs.writeFileSync(file, script);
    await must('Installing Claude Code', 'bash', [file], signal);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  await ensureAcpx(signal);
  const claude = findBin('claude');
  if (!claude) throw new Error("Claude Code's installer finished but left no claude command.");
  const list = await run(claude, ['plugin', 'marketplace', 'list']);
  if (!list.stdout.includes('shephrd')) await must('Adding the Shephrd plugin', claude, ['plugin', 'marketplace', 'add', REPO_ROOT], signal);
  await must('Adding the Shephrd plugin', claude, ['plugin', 'install', 'shephrd@shephrd'], signal);
}

export const installNomac = (signal: AbortSignal) => npmInstall(['@nomac/cli'], signal);

/**
 * Paron (paron.dev), the iPhone app's build tool (docs/paron.md). Pinned: it is an alpha, so a new release is taken on
 * purpose, with the SHA-256 GitHub shows for each archive. `mobile/scripts/paron.sh` reads the same pin for its box.
 */
const PARON_VERSION = '0.1.0-alpha.3';
const PARON_SHA256: Record<string, string> = {
  'Darwin-arm64': '92007e216f2c1d5b00b3b5b7c5c046b23270fb44501542c785c4089c62463da6',
  'Linux-aarch64': 'a11960b629db25b49af3c5e8df7bdbb611fdcaa1d01c713cdb78150b412bd478',
  'Linux-x86_64': '2d38f0e0bbab068a10a99698db1b8abb7dd70feed2ec522293d0daee5bef71fd',
};

export function paronAsset(platform: string = process.platform, arch: string = process.arch): { url: string; sha256: string } {
  const system = ({ 'darwin-arm64': 'Darwin-arm64', 'linux-arm64': 'Linux-aarch64', 'linux-x64': 'Linux-x86_64' } as Record<string, string>)[`${platform}-${arch}`];
  if (!system) throw new Error(`Paron has no build for ${platform} ${arch}.`);
  return { url: `https://github.com/matinzd/paron/releases/download/v${PARON_VERSION}/paron-${system}.tar.xz`, sha256: PARON_SHA256[system]! };
}

/** Paron into `<prefix>/bin` and `<prefix>/lib/paron`, where its own installer puts it (it finds its engine from its own path). */
export async function installParon(signal: AbortSignal, prefix: string = path.dirname(binDir())): Promise<void> {
  const { url, sha256 } = paronAsset();
  const archive = await download(url, signal);
  if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new Error("The Paron download didn't match its checksum, so it wasn't installed.");
  // Unpacked beside its place, so the moves below never cross a disk.
  fs.mkdirSync(prefix, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(prefix, '.shephrd-paron-'));
  try {
    const file = path.join(tmp, 'paron.tar.xz');
    fs.writeFileSync(file, archive);
    await must('Unpacking Paron', 'tar', ['-xf', file, '-C', tmp], signal);
    for (const dir of ['bin', 'lib']) fs.mkdirSync(path.join(prefix, dir), { recursive: true });
    fs.rmSync(path.join(prefix, 'lib', 'paron'), { recursive: true, force: true });
    fs.renameSync(path.join(tmp, 'paron', 'lib', 'paron'), path.join(prefix, 'lib', 'paron'));
    fs.renameSync(path.join(tmp, 'paron', 'bin', 'paron'), path.join(prefix, 'bin', 'paron'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Claude Code's first-run theme screen would hold a Session's pane (nobody is watching it), so a server set up from the
 * app skips it. Every other key is kept, and a file that isn't JSON is left alone.
 */
export function finishClaudeOnboarding(file: string = path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), '.claude.json')): void {
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json) || json.hasCompletedOnboarding) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...json, hasCompletedOnboarding: true }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
