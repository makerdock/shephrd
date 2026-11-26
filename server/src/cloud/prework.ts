/**
 * The shell Shephrd runs inside a cloud box, built as strings here so it is reviewed and unit-tested in one place.
 *
 * Every script goes to the box on **stdin** (`bash -s`), never in argv, and carries no credential: git and `gh` reach
 * GitHub through the Instabox Secret attached at create (`GH_TOKEN`, a placeholder the egress proxy swaps), and Claude
 * Code reaches Anthropic the same way (`CLAUDE_CODE_OAUTH_TOKEN`). Values that come from users or agents (the brief,
 * the branch) are base64-encoded or checked against a strict pattern before they are put into a script.
 */

/** Where the repo lives in the box. The snapshot (`scripts/cloud/build-snapshot.ts`) clones it here. */
export const WORK_ROOT = '/data/work';
/** The tmux session Claude Code runs in; the mirror pane attaches to it. */
export const TMUX_SESSION = 'agent';

const BRANCH_RE = /^(feat|fix)\/[a-z0-9][a-z0-9-]{0,60}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;

export class PreworkInputError extends Error {}

export function repoDir(repo: string): string {
  if (!REPO_RE.test(repo) || repo.split('/').some((part) => /^\.+$/.test(part))) throw new PreworkInputError(`bad repo ${JSON.stringify(repo)}`);
  return `${WORK_ROOT}/${repo.split('/')[1]}`;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

export interface PreworkInput {
  /** `owner/repo` on GitHub, from the Workspace's `origin`. */
  repo: string;
  /** The Session's new branch, `feat/<slug>-<tag>` or `fix/…`. */
  branch: string;
  /** The remote default branch to cut it from (`main`). */
  base: string;
  /** The whole first message: kind brief + prompt + reporting footer. Not secret, but untrusted text. */
  brief: string;
}

/**
 * Prepare the box for a Session and start Claude Code: clone the repo if the snapshot didn't, fetch, create the branch
 * from `origin/<base>`, write the brief, trust the folder for Claude Code, and start Claude Code in tmux with the brief
 * as its first message. Idempotent enough to re-run after a failed step: an existing branch is checked out, an existing
 * tmux session is left alone.
 */
export function preworkScript(input: PreworkInput): string {
  const dir = repoDir(input.repo);
  if (!BRANCH_RE.test(input.branch)) throw new PreworkInputError(`bad branch ${JSON.stringify(input.branch)}`);
  if (!REF_RE.test(input.base) || input.base.startsWith('-')) throw new PreworkInputError(`bad base ${JSON.stringify(input.base)}`);
  return `set -euo pipefail
export GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME/.shephrd" ${WORK_ROOT}
if [ ! -d '${dir}/.git' ]; then
  gh auth setup-git >/dev/null 2>&1 || true
  git clone --quiet 'https://github.com/${input.repo}.git' '${dir}'
fi
cd '${dir}'
git fetch --quiet origin
# A fresh box has no git identity; commits are authored as the agent, repo-local (nothing global changes).
git config user.name >/dev/null || git config user.name 'Claude (Shephrd cloud Session)'
git config user.email >/dev/null || git config user.email 'noreply@anthropic.com'
if git show-ref --verify --quiet 'refs/heads/${input.branch}'; then
  git switch --quiet '${input.branch}'
elif git show-ref --verify --quiet 'refs/remotes/origin/${input.branch}'; then
  git switch --quiet --track 'origin/${input.branch}'
else
  git switch --quiet -c '${input.branch}' 'origin/${input.base}'
fi
echo '${b64(input.brief)}' | base64 -d > "$HOME/.shephrd/brief.md"
: > "$HOME/.shephrd/outbox.jsonl"
rm -rf "$HOME/${INBOX_DIR}" && mkdir -p "$HOME/${INBOX_DIR}"
node -e '
const fs = require("fs"), p = require("os").homedir() + "/.claude.json";
let j = {}; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
j.hasCompletedOnboarding = true;
j.projects = j.projects || {};
j.projects[process.argv[1]] = Object.assign({}, j.projects[process.argv[1]], { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true });
fs.writeFileSync(p, JSON.stringify(j, null, 2));
' '${dir}'
if ! tmux has-session -t ${TMUX_SESSION} 2>/dev/null; then
  tmux new-session -d -s ${TMUX_SESSION} -x 200 -y 50 -c '${dir}' \\
    -e SHEPHRD_CLOUD=1 -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 -e DISABLE_TELEMETRY=1 -e DISABLE_ERROR_REPORTING=1 \\
    'claude --dangerously-skip-permissions "$(cat "$HOME/.shephrd/brief.md")"; exec bash -l'
fi
echo SHEPHRD_PREWORK_OK
`;
}

/** Read the outbox from a byte offset: first line is the file's size, then at most `max` bytes from `offset`. */
export function outboxReadScript(offset: number, max = 512 * 1024): string {
  const o = Math.max(0, Math.floor(offset));
  const m = Math.max(1, Math.floor(max));
  return `f="$HOME/.shephrd/outbox.jsonl"
if [ ! -f "$f" ]; then echo 0; exit 0; fi
size=$(stat -c %s "$f")
echo "$size"
if [ "$size" -gt ${o} ]; then tail -c +${o + 1} "$f" | head -c ${m}; fi
`;
}

/** Where replies land in the box, relative to its home; the plugin waits on `<INBOX_DIR>/<id>.json`. */
export const INBOX_DIR = '.shephrd/inbox';
const INBOX_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Write replies into the box's inbox, each atomically (a dot-tmp file, then `mv` over the final name, so the plugin
 * never reads half a reply). The JSON goes in base64 inside the script, which travels on stdin, never in argv. Ids
 * must be safe file names (`CALL_ID_RE`); anything else throws before a script is built.
 */
export function inboxWriteScript(replies: { id: string; json: string }[]): string {
  const lines = ['set -eu', `d="$HOME/${INBOX_DIR}"`, 'mkdir -p "$d"'];
  for (const r of replies) {
    if (!INBOX_ID_RE.test(r.id)) throw new PreworkInputError(`bad inbox id ${JSON.stringify(r.id.slice(0, 100))}`);
    lines.push(`printf %s '${b64(r.json)}' | base64 -d > "$d/.${r.id}.tmp" && mv -f "$d/.${r.id}.tmp" "$d/${r.id}.json"`);
  }
  lines.push('echo SHEPHRD_INBOX_OK');
  return `${lines.join('\n')}\n`;
}

export interface OutboxRead {
  size: number;
  chunk: string;
}

export function parseOutboxRead(stdout: string): OutboxRead | null {
  const nl = stdout.indexOf('\n');
  const head = nl < 0 ? stdout : stdout.slice(0, nl);
  const size = Number(head.trim());
  if (!Number.isFinite(size) || size < 0 || head.trim() === '') return null;
  return { size, chunk: nl < 0 ? '' : stdout.slice(nl + 1) };
}

/** Uncommitted files and commits not on the remote, in the Session's checkout, as one JSON line. */
export function unpushedScript(repo: string): string {
  const dir = repoDir(repo);
  return `cd '${dir}' 2>/dev/null || { echo '{"readable":false}'; exit 0; }
u=$(git status --porcelain | wc -l | tr -d ' ')
if a=$(git rev-list --count '@{u}..HEAD' 2>/dev/null); then up=1; else up=0; a=$(git rev-list --count HEAD --not --remotes 2>/dev/null || echo 1); fi
b=$(git rev-parse --abbrev-ref HEAD)
echo "{\\"readable\\":true,\\"uncommitted\\":$u,\\"unpushed\\":$a,\\"upstream\\":$up,\\"branch\\":\\"$b\\"}"
`;
}

export interface UnpushedFacts {
  readable: boolean;
  uncommitted: number;
  unpushed: number;
  noUpstream: boolean;
  branch: string | null;
}

/** The close check's reading. Anything unparseable counts as unreadable, which `describeUnpushed` treats as unsafe. */
export function parseUnpushed(stdout: string): UnpushedFacts {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  try {
    const j = JSON.parse(line) as Record<string, unknown>;
    if (j.readable !== true) return { readable: false, uncommitted: 0, unpushed: 0, noUpstream: false, branch: null };
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 1);
    return { readable: true, uncommitted: n(j.uncommitted), unpushed: n(j.unpushed), noUpstream: j.upstream === 0, branch: typeof j.branch === 'string' ? j.branch : null };
  } catch {
    return { readable: false, uncommitted: 0, unpushed: 0, noUpstream: false, branch: null };
  }
}

/** Why closing would lose work, in words; empty when everything is on the remote. An unreadable box is never "safe". */
export function describeUnpushed(f: UnpushedFacts): string[] {
  if (!f.readable) return ["a checkout that couldn't be read (box unreachable or repo missing)"];
  const out: string[] = [];
  if (f.uncommitted) out.push(`${f.uncommitted} uncommitted file${f.uncommitted === 1 ? '' : 's'}`);
  if (f.unpushed) out.push(`${f.unpushed} unpushed commit${f.unpushed === 1 ? '' : 's'}${f.noUpstream ? ' (branch never pushed)' : ''}`);
  return out;
}

/** The command the mirror pane runs on the box (after the provider's ssh prefix): attach to Claude Code's tmux. */
export const ATTACH_COMMAND = ['tmux', 'new-session', '-A', '-s', TMUX_SESSION];
