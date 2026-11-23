import fs from 'node:fs';
import path from 'node:path';
import type { Artifact, ArtifactAction, ArtifactContent, ArtifactKind, ArtifactSource } from '@shephrd/shared';
import { parseRich } from '../rich-ui/index.ts';
import { listPlanFiles, readWorkingFile, repoInfo, showAt } from './git.ts';
import {
  ArtifactError,
  applyAction,
  applyVersion,
  findByKey,
  getArtifact,
  getSnapshot,
  hashText,
  newArtifact,
  saveArtifact,
  summaryOf,
  titleOf,
} from './store.ts';

/**
 * The registry's operations over git and the store, with no Fleet: `recordVersion` (publish and auto-detect share it),
 * `scanCheckout` (auto-detect for one Session's checkout), `readContent` (commit → working copy while uncommitted →
 * branch tip → snapshot), `review` (an action plus the message for the owner), and `reviewMessage`.
 */

export interface Owner {
  workspaceId: string;
  orchestratorId: string | null;
  ownerName: string | null;
  requestId: string | null;
}

export interface VersionInput extends Owner {
  path: string;
  branch: string | null;
  commit: string | null;
  text: string;
  source: ArtifactSource;
  by: 'agent' | 'shephrd';
  kind?: ArtifactKind;
  title?: string;
  summary?: string | null;
  ready?: boolean;
}

export interface Recorded {
  artifact: Artifact;
  created: boolean;
  /** The text changed (or it's new). */
  changed: boolean;
  /** Anything about the row changed, so the apps should hear about it. */
  touched: boolean;
}

/** Create or update the artifact at Workspace + branch + path with this text. */
export function recordVersion(v: VersionInput, now = Date.now()): Recorded {
  const hash = hashText(v.text);
  const version = {
    title: v.title?.trim() || titleOf(v.text, v.path),
    kind: v.kind ?? 'plan',
    summary: v.summary?.trim() || summaryOf(v.text),
    branch: v.branch,
    commit: v.commit,
    contentHash: hash,
    ready: v.ready,
  };
  const existing = findByKey(v.workspaceId, v.branch, v.path);
  if (!existing) {
    const artifact = newArtifact({ ...v, ...version, source: v.source }, { by: v.by, now });
    saveArtifact(artifact, { hash, text: v.text });
    return { artifact, created: true, changed: true, touched: true };
  }
  const { artifact, changed } = applyVersion(existing.artifact, existing.hash, version, { by: v.by, source: v.source, now });
  // A Session that took over (or was reopened under a new tab id) becomes the owner.
  const owned = v.orchestratorId && artifact.orchestratorId !== v.orchestratorId ? { ...artifact, orchestratorId: v.orchestratorId, ownerName: v.ownerName, requestId: v.requestId ?? artifact.requestId } : artifact;
  const touched = owned !== existing.artifact;
  if (touched) saveArtifact(owned, changed ? { hash, text: v.text } : undefined);
  return { artifact: owned, created: false, changed, touched };
}

/** Auto-detect: every `docs/plans/**\/*.md` in one Session's checkout, recorded as `detected`. Returns what moved. */
export async function scanCheckout(checkout: string, owner: Owner): Promise<Recorded[]> {
  if (!fs.existsSync(checkout)) return [];
  const repo = await repoInfo(checkout);
  if (!repo) return [];
  const out: Recorded[] = [];
  for (const rel of await listPlanFiles(repo.top)) {
    const file = await readWorkingFile(repo.top, rel, repo.branch);
    if (!file) continue;
    const r = recordVersion({ ...owner, path: rel, branch: repo.branch, commit: file.commit, text: file.text, source: 'detected', by: 'shephrd' });
    if (r.touched) out.push(r);
  }
  return out;
}

/**
 * The artifact's text: at its commit (from the Workspace root, so a removed worktree doesn't matter); if it was
 * uncommitted, the Session's working copy (`checkout`) while it exists; else the branch tip; else the copy Shephrd kept.
 */
export async function readContent(a: Artifact, opts: { root: string | null; checkout?: string | null }): Promise<ArtifactContent> {
  const done = (markdown: string, from: ArtifactContent['from']): ArtifactContent => ({ artifact: a, markdown, from, rich: parseRich(markdown) ?? [{ kind: 'markdown', text: markdown }] });
  if (opts.root && a.commit) {
    const t = await showAt(opts.root, a.commit, a.path);
    if (t != null) return done(t, 'commit');
  }
  // Uncommitted when last seen: the working copy is the newest text, while the Session's checkout is still there.
  if (!a.commit && opts.checkout && fs.existsSync(opts.checkout)) {
    const file = await readWorkingFile(fs.realpathSync(opts.checkout), a.path, a.branch);
    if (file) return done(file.text, 'worktree');
  }
  if (opts.root && a.branch) {
    const t = await showAt(opts.root, a.branch, a.path);
    if (t != null) return done(t, 'branch');
  }
  const snap = getSnapshot(a.workspaceId, a.id).text;
  if (snap != null) return done(snap, 'snapshot');
  throw new ArtifactError(410, `${a.path} is no longer on ${a.branch ?? 'any branch'} and Shephrd kept no copy`);
}

const short = (c: string | null) => (c ? c.slice(0, 7) : 'uncommitted');
const kindWord: Record<ArtifactKind, string> = { plan: 'plan', prd: 'PRD', 'design-note': 'design note', brief: 'brief' };

/** What the owner is told after a review action; null when nobody needs to hear (archive, reopen, …). */
export function reviewMessage(a: Artifact, action: ArtifactAction, comment: string | null): string | null {
  const what = `your ${kindWord[a.kind]} “${a.title}” (${a.id}, ${a.path} @ ${short(a.commit)}${a.branch ? ` on ${a.branch}` : ''})`;
  const said = comment ? ` The user said: “${comment}”` : '';
  switch (action) {
    case 'approve':
      return a.kind === 'plan' || a.kind === 'prd'
        ? `The user approved ${what}.${said} Go ahead and build it as planned: keep report_plan current and report_to_workspace when a PR opens.`
        : `The user approved ${what}.${said}`;
    case 'request-changes':
      return `The user requested changes to ${what}.${said} Update the document on your branch, commit it, then call publish_artifact for ${a.path} with ready: true so it goes back for approval. Don't start building until it is approved.`;
    case 'reject':
      return `The user rejected ${what}.${said} Don't build it; ask the Workspace agent what to do instead if it isn't clear.`;
    case 'supersede':
      return a.supersededBy ? `The user marked ${what} as superseded by ${a.supersededBy}.${said}` : null;
    default:
      return null;
  }
}

/** Apply a user's review action and return the artifact plus the message for its owner (if any). */
export function review(
  workspaceId: string,
  id: string,
  action: ArtifactAction,
  body: { comment?: unknown; supersededBy?: unknown },
  by: 'user' | 'agent' = 'user',
): { artifact: Artifact; message: string | null } {
  const a = getArtifact(workspaceId, id);
  if (!a) throw new ArtifactError(404, `no artifact ${id} in this Workspace`);
  const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 4000) : null;
  let supersededBy: string | null = null;
  if (action === 'supersede' && typeof body.supersededBy === 'string' && body.supersededBy) {
    if (body.supersededBy === id || !getArtifact(workspaceId, body.supersededBy)) throw new ArtifactError(400, `no artifact ${body.supersededBy} in this Workspace to supersede it with`);
    supersededBy = body.supersededBy;
  }
  const next = applyAction(a, action, { by, comment, supersededBy });
  saveArtifact(next);
  return { artifact: next, message: reviewMessage(next, action, comment) };
}

/** A path an agent gave (absolute or relative to its cwd), as a path relative to its checkout's top. */
export function relativeToTop(top: string, cwd: string, p: string): string | null {
  const abs = path.resolve(cwd, p);
  const real = fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  if (!real.startsWith(`${top}${path.sep}`)) return null;
  return path.relative(top, real).split(path.sep).join('/');
}
