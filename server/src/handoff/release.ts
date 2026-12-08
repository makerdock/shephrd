/**
 * `attach_release_asset`: put an uploaded file on a GitHub Release with the **server's** `gh` login. A box's own token
 * can't reach uploads.github.com, and the server's tokens never go to a box: only the file's id and the repo come in.
 *
 * Scope: the artifact must belong to the caller's Workspace, and `repo` must be one of that Workspace's own repos
 * (`workspaceRepos`: its `origin`, plus what `gh` resolves a renamed repo to). Any other repo is a 403, whoever asks.
 */
import fs from 'node:fs';
import { type GhRunner, defaultGhRunner, parseFullName } from '../github/gh.ts';
import { workspaceRepos } from '../workspace-agent/scope.ts';
import { UploadError, finalPath, findUpload } from './store.ts';

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._/+-]{0,99}$/;
export const RELEASE_UPLOAD_TIMEOUT_MS = 10 * 60_000;

export interface AttachInput {
  workspaceId: string;
  workspaceRoot: string | null;
  artifactId: unknown;
  repo: unknown;
  tag?: unknown;
  releaseId?: unknown;
  clobber?: unknown;
}

export interface AttachDeps {
  gh?: GhRunner;
  repos?: (root: string | null) => Promise<ReadonlySet<string>>;
}

export interface Attached {
  ok: true;
  repo: string;
  tag: string;
  asset: string;
  size: number;
  url: string | null;
}

export async function attachReleaseAsset(i: AttachInput, deps: AttachDeps = {}): Promise<Attached> {
  const gh = deps.gh ?? defaultGhRunner;
  const full = parseFullName(i.repo);
  if (!full) throw new UploadError(400, 'repo: owner/name');
  const repo = `${full.owner}/${full.name}`;
  if (typeof i.artifactId !== 'string') throw new UploadError(400, 'artifactId: required (the id upload_artifact returned)');
  const up = findUpload(i.artifactId);
  if (!up || up.workspaceId !== i.workspaceId) throw new UploadError(404, `no uploaded file ${i.artifactId} in this Workspace`);
  if (up.state !== 'done') throw new UploadError(409, `${up.id} is not completely uploaded yet`);
  const own = await (deps.repos ?? workspaceRepos)(i.workspaceRoot);
  if (!own.has(repo.toLowerCase())) throw new UploadError(403, `${repo} is not one of this Workspace's repos${own.size ? ` (${[...own].join(', ')})` : ''}; releases can only be attached there`);
  const stored = finalPath(up);
  if (!fs.existsSync(stored)) throw new UploadError(410, `${up.id}: the file is gone from the server (uploads are kept 14 days)`);

  let tag: string;
  if (i.tag !== undefined && i.tag !== null && i.tag !== '') {
    if (i.releaseId !== undefined && i.releaseId !== null && i.releaseId !== '') throw new UploadError(400, 'give releaseId or tag, not both');
    if (typeof i.tag !== 'string' || !TAG_RE.test(i.tag)) throw new UploadError(400, 'tag: not a valid release tag');
    tag = i.tag;
  } else {
    const id = typeof i.releaseId === 'number' ? String(i.releaseId) : i.releaseId;
    if (typeof id !== 'string' || !/^\d{1,15}$/.test(id)) throw new UploadError(400, 'give releaseId (a number) or tag');
    const r = await gh(['api', `repos/${repo}/releases/${id}`, '--jq', '.tag_name']);
    tag = r.stdout.trim();
    if (r.code !== 0 || !TAG_RE.test(tag)) throw new UploadError(404, `release ${id} not found in ${repo}: ${r.stderr.trim().slice(0, 300)}`);
  }

  const args = ['release', 'upload', tag, stored, '--repo', repo, ...(i.clobber === false ? [] : ['--clobber'])];
  const up2 = await gh(args, RELEASE_UPLOAD_TIMEOUT_MS);
  if (up2.code !== 0) throw new UploadError(502, `gh release upload failed: ${(up2.stderr || up2.stdout).trim().slice(0, 500)}`);
  // Confirm what GitHub now lists (the asset's URL); the upload itself already succeeded, so a failed look is not an error.
  let url: string | null = null;
  const view = await gh(['release', 'view', tag, '--repo', repo, '--json', 'assets']);
  if (view.code === 0) {
    try {
      const assets = (JSON.parse(view.stdout) as { assets?: { name: string; url: string }[] }).assets ?? [];
      url = assets.find((a) => a.name === up.name)?.url ?? null;
    } catch {}
  }
  return { ok: true, repo, tag, asset: up.name, size: up.size, url };
}
