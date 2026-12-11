import { execFile, spawn } from 'node:child_process';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { promisify } from 'node:util';
import type { Orchestrator } from '@shephrd/shared';
import { ownChild } from '../shutdown.ts';

/**
 * Workspace scoping: what a Workspace's repo is, and whether a PR or a fleet ref belongs to it.
 *
 * Every PR a Workspace agent sees (the health check, "Needs you", the per-turn context, `list_sessions`, reports) and
 * every PR it may merge must be in the Workspace's own GitHub repo. A tab's transcript or reported plan can mention any
 * PR (a relay of another Workspace's Sessions, a link in a summary), so a PR URL alone proves nothing about ownership.
 *
 * - `workspaceRepos(root)`: the repo's `owner/repo` names, lowercased: the `origin` remote (or the first remote) as
 *   written, plus what `gh repo view` resolves it to (a renamed or transferred repo keeps an old remote URL while its
 *   PRs live under the new owner). A repo with no GitHub remote has none, so **no** GitHub PR counts as its own.
 * - `prInScope(url, repos)` / `scopePrs`: the filter. Pure.
 * - `refWorkspace(ref)`: the Workspace id in a herdr ref (`wH:tCH` → `wH`), for routing reports.
 * - `headlessEnv()`: the environment for the server's own Claude processes (the Agent SDK Workspace agent and Haiku
 *   turns). herdr's Claude hook binds a session to the pane named by `HERDR_PANE_ID`, so a server started inside a herdr
 *   pane would otherwise hand that pane every headless session: the pane's transcript, PRs and reports would then be
 *   another Workspace's. This was the cause of the shephrd tab carrying lumen's PRs.
 * - `spawnHeadless()`: how the SDK starts those Claude processes: in their own process group. herdr detects an agent
 *   from a pane's foreground process group, so a server started inside a herdr pane otherwise made that pane a
 *   "claude" agent whenever its Workspace agent ran, and "closed" it when the agent idled out (the tab flapping).
 */

const run = promisify(execFile);
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;
const TTL_MS = 10 * 60_000;

/** The pane/tab/workspace identity herdr's hooks read. The socket path stays: headless agents may still run `herdr`. */
export const HERDR_IDENTITY_ENV = ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID'] as const;

/** `process.env` without the herdr pane identity: for every Claude process the server starts itself. */
export function headlessEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const k of HERDR_IDENTITY_ENV) delete out[k];
  return out;
}

/**
 * The SDK's `spawnClaudeCodeProcess` for every Claude process the server starts itself: the default spawn, but
 * `detached` (a process group of its own), so it is never in the foreground group of the terminal the server runs in.
 * It still ends with the server: the SDK kills it on close, it exits when its stdin (the server's pipe) closes, and
 * `ownChild` (shutdown.ts) has the server's exit stop it and its MCP servers.
 */
export function spawnHeadless(o: SpawnOptions): SpawnedProcess {
  return ownChild(spawn(o.command, o.args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ['pipe', 'pipe', 'ignore'], detached: true, windowsHide: true }));
}

/** `owner/repo` (lowercased) of a GitHub remote URL (https, ssh or scp-style), or null for anything else. */
export function repoOfRemote(url: string): string | null {
  const m = url.trim().match(/github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** `owner/repo` (lowercased) of a GitHub PR URL, or null when it isn't one. */
export function prRepo(url: string): string | null {
  const m = url.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** Whether a PR URL is in one of the Workspace's repos. An unknown repo (no GitHub remote) owns no PR. */
export function prInScope(url: string, repos: ReadonlySet<string>): boolean {
  const repo = prRepo(url);
  return !!repo && repos.has(repo);
}

/** The items whose `url` is in scope. */
export function scopePrs<T extends { url?: string | null }>(prs: readonly T[], repos: ReadonlySet<string>): T[] {
  return prs.filter((p) => !!p.url && prInScope(p.url, repos));
}

/**
 * A plan's or ledger's PR entry: by its URL when it has one; a bare number can only mean the Workspace's own repo, so
 * it counts only when that repo is known.
 */
export function planPrInScope(p: { url?: string | null }, repos: ReadonlySet<string>): boolean {
  return p.url ? prInScope(p.url, repos) : repos.size > 0;
}

/** The Workspace id of a herdr ref (`wH:tCH`, `wH:p3` → `wH`), or null when the ref isn't one. */
export function refWorkspace(ref: string): string | null {
  return ref.match(/^(w[A-Za-z0-9]+):[A-Za-z0-9]+$/)?.[1] ?? null;
}

const cache = new Map<string, { at: number; repos: Promise<Set<string>> }>();
/** Roots whose repo `gh` couldn't resolve the last time: a renamed repo's own PRs look foreign there. */
const unresolved = new Set<string>();

/** Whether the Workspace's repos are known for sure (`workspaceRepos` read the remote and `gh` resolved it). */
export const reposResolved = (root: string | null | undefined): boolean => !!root && !unresolved.has(root);

async function resolveRepos(root: string): Promise<Set<string>> {
  const repos = new Set<string>();
  const env = { ...process.env, PATH, GH_PROMPT_DISABLED: '1' };
  let remote = '';
  try {
    remote = (await run('git', ['-C', root, 'remote', 'get-url', 'origin'], { timeout: 5_000, env })).stdout.trim();
  } catch {
    try {
      const first = (await run('git', ['-C', root, 'remote'], { timeout: 5_000, env })).stdout.split('\n')[0]?.trim();
      if (first) remote = (await run('git', ['-C', root, 'remote', 'get-url', first], { timeout: 5_000, env })).stdout.trim();
    } catch {
      // not a git repo
    }
  }
  unresolved.add(root);
  const literal = remote ? repoOfRemote(remote) : null;
  if (!literal) return repos;
  repos.add(literal);
  try {
    const name = (await run('gh', ['repo', 'view', literal, '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { timeout: 15_000, env })).stdout.trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(name)) {
      repos.add(name.toLowerCase());
      unresolved.delete(root);
    }
  } catch {
    // gh missing or offline: the remote's own name still scopes it
  }
  return repos;
}

/**
 * The Session or Project a ref names, among `orchestrators`: its tab id, Lead pane, branch, request id, or name
 * (case-insensitive). The Workspace agent's tools (`agent.ts`) and a call's tools (`calls/tools.ts`) resolve refs here.
 */
export function findSession(orchestrators: readonly Orchestrator[], ref: string): Orchestrator | undefined {
  const needle = ref.trim().toLowerCase();
  return orchestrators.find((o) => o.id === ref || o.leadPaneId === ref || o.session?.branch === ref || o.name.toLowerCase() === needle || o.session?.requestId === ref);
}

/** The Workspace's GitHub repos (see the file comment), cached 10 min per root. Empty when unknown. */
export function workspaceRepos(root: string | null | undefined): Promise<Set<string>> {
  if (!root) return Promise.resolve(new Set());
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.repos;
  const repos = resolveRepos(root).catch(() => new Set<string>());
  cache.set(root, { at: Date.now(), repos });
  return repos;
}

/** Tests: pin a root's repos without git or gh. */
export function setWorkspaceReposForTest(root: string, repos: string[]) {
  cache.set(root, { at: Date.now() + 365 * 24 * 3_600_000, repos: Promise.resolve(new Set(repos.map((r) => r.toLowerCase()))) });
}
