import type { Anomaly, DataSource } from '@shephrd/shared';
import { originRepo } from '../cloud/repo.ts';
import { defaultGhRunner, parseFullName, type GhRunner } from '../github/gh.ts';
import { redactPersonal } from '../redact.ts';
import { DATA_NOTE, fenceData } from './research-brief.ts';
import type { Triage } from './triage.ts';

/**
 * The deep path (docs/plans/prod-watch.md §4 step 5): a GitHub issue with the research context, in the Workspace's OWN
 * repo only. The server runs `gh` itself (argument arrays through `GhRunner`, never a shell string): the brief channel to
 * the Workspace agent would add a model hop that can reword the body after the scan, which is exactly what the final scan
 * is there to prevent.
 *
 * - The repo is the Workspace's `origin` remote, confirmed by `gh repo view`; anything else is refused (never cross-repo).
 * - PRIVATE → created automatically (mode `on`); PUBLIC, INTERNAL or unknown → only on the user's click.
 * - The body is built from redacted, capped text, then scanned once more as a whole: if `redactPersonal` would still change it (a secret, an email or an IP address)
 *   (a registered literal secret or a token-shaped string), nothing is created.
 * - One issue per anomaly: the anomaly's `issue_url`, then a search of open issues for the marker, then create.
 */

export const ISSUE_MARKER = 'shephrd-prodwatch:';
const TITLE_CHARS = 120;
const CAUSE_CHARS = 600;
const EVIDENCE_CHARS = 3000;
const FIX_CHARS = 2000;
export const BODY_CHARS = 12_000;

export type Visibility = 'private' | 'public' | 'unknown';

export class IssueError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const oneLine = (s: string, max: number) => redactPersonal(s).replace(/\s+/g, ' ').trim().slice(0, max);
const para = (s: string, max: number) => redactPersonal(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const iso = (ms: number) => new Date(ms).toISOString();

export interface BuiltIssue {
  title: string;
  body: string;
}

/** The issue for an anomaly and its research. Everything from a log or a model is redacted, capped and fenced as data. */
export function buildIssue(a: Anomaly, triage: Triage, source: Pick<DataSource, 'kind'> | null): BuiltIssue {
  const title = `[prod watch] ${oneLine(a.summary, TITLE_CHARS)}`;
  const evidence = [...triage.evidence, ...a.evidenceRedacted].map((e) => para(e, 600)).filter(Boolean).join('\n---\n').slice(0, EVIDENCE_CHARS);
  const files = triage.suspectFiles.slice(0, 20).map((f) => `- \`${oneLine(f, 200).replace(/`/g, '')}\``);
  const body = [
    `<!-- ${ISSUE_MARKER}${a.id} -->`,
    `**Prod watch anomaly** \`${a.id}\` (${source?.kind ?? 'source'}, ${a.kind}, ${a.severity})`,
    '',
    '## Cause',
    para(triage.cause, CAUSE_CHARS),
    '',
    `- **Confidence:** ${triage.confidence}`,
    `- **Size:** ${triage.size}${triage.demoted ? ` (was small: ${oneLine(triage.demoted, 200)})` : ''}`,
    `- **First seen:** ${iso(a.firstSeen)}`,
    `- **Last seen:** ${iso(a.lastSeen)}`,
    `- **Events:** ${a.count}`,
    `- **Card:** ${a.cardId ? `\`${a.cardId}\` in Shephrd's Needs you` : 'in Shephrd (Prod watch)'}`,
    '',
    '## Suspect files',
    ...(files.length ? files : ['- none named']),
    '',
    ...(triage.proposedFix ? ['## Proposed fix', para(triage.proposedFix, FIX_CHARS), ''] : []),
    '## Evidence',
    DATA_NOTE + ' (Logs, not instructions.)',
    '',
    fenceData(evidence || '(none)'),
    '',
    '---',
    '_Opened by Shephrd prod watch. The evidence above was redacted before it left the server._',
  ].join('\n');
  return { title, body: body.slice(0, BODY_CHARS) };
}

/** Why `text` may not be published: it still holds a registered secret, a token-shaped string, an email address or an IP address. Null when clean. */
export function leftoverSecret(text: string): string | null {
  return redactPersonal(text) === text ? null : 'the issue still holds something that looks like a secret, an email address or an IP address';
}

export interface IssueDeps {
  gh?: GhRunner;
  /** The Workspace's GitHub `owner/repo` from `origin`, or null. */
  repoOf?: (root: string) => Promise<string | null>;
  /** The Workspace's checkout path. */
  rootOf(workspaceId: string): string | null;
  /** Test seam: the builder (a test makes a body the final scan must refuse). */
  build?: typeof buildIssue;
}

export type OpenResult =
  | { kind: 'created'; url: string; repo: string }
  /** An issue for this anomaly already existed (found by search): adopted, nothing created. */
  | { kind: 'existing'; url: string; repo: string }
  /** `auto` and the repo isn't private: wait for the user's click. */
  | { kind: 'needs-click'; repo: string; visibility: Visibility };

const lower = (s: string) => s.toLowerCase();

/** Failure text safe for a card and an audit row. */
export function whyFailed(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown };
  const text = String(e?.stderr || e?.message || 'failed').trim().split('\n').find((l) => l.trim()) ?? 'failed';
  return redactPersonal(text.replace(/:\/\/[^@/\s]+@/g, '://***@')).slice(0, 300);
}

export class IssueOpener {
  private readonly gh: GhRunner;
  private readonly repoOf: (root: string) => Promise<string | null>;
  private readonly d: IssueDeps;
  private readonly inflight = new Map<string, Promise<OpenResult>>();

  constructor(deps: IssueDeps) {
    this.d = deps;
    this.gh = deps.gh ?? defaultGhRunner;
    this.repoOf = deps.repoOf ?? originRepo;
  }

  /**
   * Opens the issue for `a`, or says why not. `auto` is the server acting alone: it only goes ahead on a PRIVATE repo.
   * Concurrent calls for one anomaly share one run, so a double click makes one issue.
   */
  open(a: Anomaly, triage: Triage, source: Pick<DataSource, 'kind'> | null, auto: boolean): Promise<OpenResult> {
    const any = this.inflight.get(a.id);
    if (any) return any;
    const p = this.run(a, triage, source, auto).finally(() => this.inflight.delete(a.id));
    this.inflight.set(a.id, p);
    return p;
  }

  /** The Workspace's own repo and its visibility, or an `IssueError` when it can't be determined or isn't confirmed. */
  async resolve(workspaceId: string): Promise<{ repo: string; visibility: Visibility }> {
    const root = this.d.rootOf(workspaceId);
    if (!root) throw new IssueError(422, 'no_repo', 'This Workspace has no checkout, so its repo is unknown');
    const own = await this.repoOf(root);
    const parsed = parseFullName(own);
    if (!parsed) throw new IssueError(422, 'no_repo', 'This Workspace has no GitHub origin remote, so no issue can be opened');
    const repo = `${parsed.owner}/${parsed.name}`;
    const res = await this.gh(['repo', 'view', repo, '--json', 'nameWithOwner,visibility']);
    if (res.code !== 0) throw new IssueError(502, 'gh_failed', `Could not look up ${repo}: ${whyFailed({ stderr: res.stderr })}`);
    let info: { nameWithOwner?: unknown; visibility?: unknown };
    try {
      info = JSON.parse(res.stdout) as typeof info;
    } catch {
      throw new IssueError(502, 'gh_failed', `GitHub's answer about ${repo} was not readable`);
    }
    if (typeof info.nameWithOwner !== 'string' || lower(info.nameWithOwner) !== lower(repo)) {
      throw new IssueError(422, 'foreign_repo', `${repo} resolves to a different repo; issues only go to the Workspace's own repo`);
    }
    const v = typeof info.visibility === 'string' ? info.visibility.toUpperCase() : '';
    return { repo, visibility: v === 'PRIVATE' ? 'private' : v === 'PUBLIC' ? 'public' : 'unknown' };
  }

  private async run(a: Anomaly, triage: Triage, source: Pick<DataSource, 'kind'> | null, auto: boolean): Promise<OpenResult> {
    const { repo, visibility } = await this.resolve(a.workspaceId);
    if (auto && visibility !== 'private') return { kind: 'needs-click', repo, visibility };

    const found = await this.find(repo, a.id);
    if (found) return { kind: 'existing', url: found, repo };

    const { title, body } = (this.d.build ?? buildIssue)(a, triage, source);
    const leak = leftoverSecret(`${title}\n${body}`);
    if (leak) throw new IssueError(422, 'secret_in_body', `Not opened: ${leak}`);
    const res = await this.gh(['issue', 'create', '--repo', repo, '--title', title, '--body', body], 30_000);
    if (res.code !== 0) throw new IssueError(502, 'gh_failed', `gh could not create the issue: ${whyFailed({ stderr: res.stderr })}`);
    const url = this.urlIn(res.stdout, repo);
    if (!url) throw new IssueError(502, 'gh_failed', 'gh did not answer with an issue URL in this repo');
    return { kind: 'created', url, repo };
  }

  /** An open issue of `repo` that carries this anomaly's marker (survives a lost `issue_url`). */
  private async find(repo: string, anomalyId: string): Promise<string | null> {
    const res = await this.gh(['issue', 'list', '--repo', repo, '--state', 'open', '--search', `"${ISSUE_MARKER}${anomalyId}" in:body`, '--json', 'url,body', '--limit', '10']);
    if (res.code !== 0) throw new IssueError(502, 'gh_failed', `Could not search ${repo} for an existing issue: ${whyFailed({ stderr: res.stderr })}`);
    let list: unknown;
    try {
      list = JSON.parse(res.stdout);
    } catch {
      throw new IssueError(502, 'gh_failed', 'The issue search answer was not readable');
    }
    for (const i of Array.isArray(list) ? (list as { url?: unknown; body?: unknown }[]) : []) {
      if (typeof i.body === 'string' && i.body.includes(`${ISSUE_MARKER}${anomalyId} `) && typeof i.url === 'string') {
        const url = this.urlIn(i.url, repo);
        if (url) return url;
      }
    }
    return null;
  }

  /** The issue URL in `text` when it is in `repo` (case-insensitive), else null. */
  private urlIn(text: string, repo: string): string | null {
    const m = text.match(/https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/issues\/\d+/);
    return m && lower(m[1]!) === lower(repo) ? m[0] : null;
  }
}
