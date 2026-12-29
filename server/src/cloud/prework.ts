/**
 * The shell Shephrd runs inside a cloud box, built as strings here so it is reviewed and unit-tested in one place.
 *
 * Every script goes to the box on **stdin** (`bash -s`), never in argv, and carries no credential: git and `gh` reach
 * GitHub through the Instabox Secret attached at create (`GH_TOKEN`, a placeholder the egress proxy swaps), and Claude
 * Code reaches Anthropic the same way (`CLAUDE_CODE_OAUTH_TOKEN`). Values that come from users or agents (the brief,
 * the branch) are base64-encoded or checked against a strict pattern before they are put into a script.
 */

import { RELAY_DENY, RELAY_HOOK_JS, RELAY_HOOK_MATCHER } from './relay-hook.ts';
import { KILL_GUARD_JS, KILL_GUARD_MATCHER } from './kill-guard.ts';
import fs from 'node:fs';
import { ensureNomacScript } from './nomac.ts';

/** Where the repo lives in the box. The snapshot (`scripts/cloud/build-snapshot.ts`) clones it here. */
export const WORK_ROOT = '/data/work';
/** The tmux session Claude Code runs in; the mirror pane attaches to it. */
export const TMUX_SESSION = 'agent';

const BRANCH_RE = /^(feat|fix)\/[a-z0-9][a-z0-9-]{0,60}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;

export class PreworkInputError extends Error {}

/**
 * Where a box keeps scratch and the npm cache: the data disk. A box's /tmp is a small tmpfs; when `npm ci` fills it npm
 * writes empty files (a 0-byte package.json), tsc goes missing and lint and the tests fail with 100+ bogus errors.
 */
export const BOX_TMPDIR = '/data/tmp';
export const BOX_NPM_CACHE = '/data/npm-cache';
/**
 * How long a hook-held prompt card waits in a box (`plugins/claude-code/hooks/prompt.mjs`): 420 s, 180 s under the hook's own
 * 600 s timeout (and 120 s under the 540 s clamp). A mirror drop or a sleeping Mac of a few minutes no longer expires the card; local panes keep 300.
 */
export const BOX_PROMPT_WAIT_S = '420';
/** The env every box shell, tmux session and Claude Code settings get. */
export const BOX_ENV: Readonly<Record<string, string>> = { TMPDIR: BOX_TMPDIR, npm_config_cache: BOX_NPM_CACHE, SHEPHRD_PROMPT_WAIT_S: BOX_PROMPT_WAIT_S };
/** Where the box's shell env file is written (sourced by `.bashrc` / `.profile`). */
export const BOX_ENV_FILE = '$HOME/.shephrd/box-env.sh';

/**
 * Script part: create the scratch and cache folders, write `BOX_ENV_FILE`, source it from the login and interactive
 * shell rc files (once), and export it for the rest of the script. Idempotent.
 */
export function boxEnvScript(): string {
  const lines = Object.entries(BOX_ENV).map(([k, v]) => `export ${k}='${v}'`);
  return `mkdir -p '${BOX_TMPDIR}' '${BOX_NPM_CACHE}' "$HOME/.shephrd"
cat > "${BOX_ENV_FILE}" <<'SHEPHRD_BOXENV'
${lines.join('\n')}
SHEPHRD_BOXENV
for rc in "$HOME/.bashrc" "$HOME/.profile"; do
  grep -qF 'shephrd/box-env.sh' "$rc" 2>/dev/null || echo '[ -f "$HOME/.shephrd/box-env.sh" ] && . "$HOME/.shephrd/box-env.sh"' >> "$rc"
done
. "${BOX_ENV_FILE}"
`;
}

/** `npm ci` in the foreground, with the box env. A failure warns and carries on (the agent can retry; the brief footer says to check `df /tmp`). */
const npmCiCommand = (ok = '', failed = '') =>
  `{ npm ci --no-audit --no-fund --loglevel=error >&2${ok}; } || { echo 'prework: npm ci failed; the agent must rerun it (check df /tmp and df /data)' >&2${failed}; }`;

/**
 * The longest the background `npm ci` gets (about what the setup exec's own 10 minutes gave it in the foreground). Then it is
 * stopped and counts as failed, so an install that hangs never keeps the agent out of its shell. Shorter than `DEPS_WAIT_S`.
 */
export const DEPS_INSTALL_S = 500;
/** The longest `deps-wait` / the Bash gate hold a command while `npm ci` runs; under the hook's own timeout, which would let the command through. */
export const DEPS_WAIT_S = 540;
export const DEPS_HOOK_TIMEOUT_S = 600;
/** What a box's brief says about the background install. */
export const DEPS_NOTE =
  'Dependencies: if the repo has a package-lock.json, Shephrd runs `npm ci` in the background while you start reading. A shell command that needs the install (npm, npx, node, tests, git commit, anything in node_modules) waits for it by itself, so just run it; to wait explicitly, run `~/.shephrd/deps-wait` (exit 0 = installed). Never start a second `npm ci` while it runs, and do not judge node_modules from a file listing before it is done. If you are told the install failed, read `~/.shephrd/deps.log` and rerun `npm ci` yourself.';

/**
 * Is this Bash command safe on a half-installed tree? Exit 0: yes, every part of it only reads (git, grep, ls, …). Exit 1:
 * wait. Quotes are not parsed: a separator inside a string only makes a command wait that needn't, never the reverse.
 * No single quote in it: it travels inside bash's single quotes.
 */
const DEPS_FREE_JS = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
let c="";try{c=String(JSON.parse(s).tool_input.command||"")}catch{}
if(!c.trim()||/node_modules|\`|\\$\\(|[<>]\\(/.test(c))process.exit(1);
const free=/^(cat|cd|cut|date|echo|gh|grep|head|jq|ls|mkdir|printf|pwd|rg|sed|sort|stat|tail|tr|tree|true|uniq|wc|which)$/;
const git=/^git( -C [^ ]+)?( --no-pager)? (blame|branch|diff|fetch|grep|log|ls-files|remote|rev-parse|show|status)( |$)/;
const parts=c.replace(/[0-9]?>&[0-9]/g,"").replace(/&>/g,">").split(/[|;&\\n]+/).map(x=>x.trim()).filter(Boolean);
process.exit(parts.every(x=>{const w=x.split(/\\s+/)[0];
if(w==="find")return !/ -(exec|ok|delete|fprint)/.test(x);
if(w==="sed")return !/ (-[a-zA-Z]*i|--in-place)/.test(x);
return free.test(w)||git.test(x)})?0:1)})`;

/** `~/.shephrd/deps-wait [seconds]`: 0 installed (or nothing to install), 1 the install failed or died, 75 still running. The lock is the truth: the kernel drops it when the installer dies. */
const DEPS_WAIT = `#!/bin/bash
d="$HOME/.shephrd"
st() { cat "$d/deps-status" 2>/dev/null || echo none; }
if [ "$(st)" = installing ]; then
  flock -s -w "\${1:-${DEPS_WAIT_S}}" "$d/deps.lock" true || { echo "npm ci is still running in this box; run the command again to keep waiting" >&2; exit 75; }
fi
case "$(st)" in ok|none) exit 0 ;; esac
echo "The background npm ci did not finish, so node_modules is missing or incomplete. Last lines of ~/.shephrd/deps.log:" >&2
tail -n 5 "$d/deps.log" >&2 2>/dev/null
echo "Run npm ci yourself before any test, lint or build (check df /tmp and df /data first)." >&2
exit 1
`;

/**
 * The box's `PreToolUse` hook for Bash (`~/.claude/settings.json`): while `npm ci` runs, a command that may touch the
 * install waits here; after a failed install the first such command is refused once with the reason (exit 2), so the agent
 * always knows. Reading commands, and every command once the install is in, pass at once.
 */
const DEPS_GATE = `#!/bin/bash
d="$HOME/.shephrd"
case "$(cat "$d/deps-status" 2>/dev/null)" in installing|failed) ;; *) exit 0 ;; esac
in=$(cat)
printf %s "$in" | node -e '${DEPS_FREE_JS}' 2>/dev/null && exit 0
"$d/deps-wait" ${DEPS_WAIT_S} && exit 0
rc=$?
[ "$rc" = 75 ] && exit 2
echo reported > "$d/.deps-status.tmp" && mv -f "$d/.deps-status.tmp" "$d/deps-status"
printf %s "$in" | grep -qE 'npm (ci|i|install)' && exit 0
exit 2
`;

/**
 * Script part: the clone's `npm ci` in the background, so a long install doesn't hold up the agent's first token. The
 * installer holds `~/.shephrd/deps.lock` from before this part returns until its result is in `deps-status`
 * (`installing` → `ok` / `failed`), and `deps-gate` (registered as a hook by prework) keeps the agent's shell off the
 * half-installed tree. `setsid` and redirected stdio let it outlive the exec. A box without `flock`, `setsid` or `timeout`, or a
 * failure to take the lock's file, installs in the foreground as before.
 */
export function depsScript(background = true): string {
  return `set_deps() { echo "$1" > "$HOME/.shephrd/.deps-status.tmp" && mv -f "$HOME/.shephrd/.deps-status.tmp" "$HOME/.shephrd/deps-status"; }
cat > "$HOME/.shephrd/deps-wait" <<'SHEPHRD_DEPS_WAIT'
${DEPS_WAIT}SHEPHRD_DEPS_WAIT
cat > "$HOME/.shephrd/deps-gate" <<'SHEPHRD_DEPS_GATE'
${DEPS_GATE}SHEPHRD_DEPS_GATE
chmod 0755 "$HOME/.shephrd/deps-wait" "$HOME/.shephrd/deps-gate"
if [ ! -f package-lock.json ]; then
  set_deps none
elif [ ${background ? 1 : 0} = 1 ] && command -v flock >/dev/null 2>&1 && command -v setsid >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 && : >> "$HOME/.shephrd/deps.lock"; then
  exec 8>>"$HOME/.shephrd/deps.lock"
  if flock -n 8; then
    set_deps installing
    setsid bash -c 'nice -n 10 timeout -k 10 ${DEPS_INSTALL_S} npm ci --no-audit --no-fund --loglevel=error 8>&- && r=ok || r=failed
echo "$r" > "$HOME/.shephrd/.deps-status.tmp" && mv -f "$HOME/.shephrd/.deps-status.tmp" "$HOME/.shephrd/deps-status"' </dev/null >"$HOME/.shephrd/deps.log" 2>&1 &
  else
    echo 'prework: npm ci is already running in this box' >&2
  fi
  exec 8>&-
else
  ${npmCiCommand(' && set_deps ok', ' && set_deps failed')}
fi
`;
}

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
  /** Who the agent is, for `~/.shephrd/context.json` (session-start.mjs reads it). Default: a Project agent. */
  context?: CloudContext;
  /** Why this box has no NoMac key (`nomacForBox`), or null/absent when it has one. Written to `~/.shephrd/nomac-status` for `mac/scripts/nomac-check.sh`. The CLI is installed either way. */
  nomacReason?: string | null;
  /** Name (never the value) of the Instabox Secret holding the GitHub token, for the auth failure message. Default `GH_TOKEN`. */
  githubSecret?: string;
  /** `npm ci` in the background (default), or before the agent starts (`SHEPHRD_CLOUD_DEPS=foreground`). */
  backgroundDeps?: boolean;
  /** What the registry says every box gets (`skills/cloud-spec.ts enabledCloudSkills` plus the built-ins). Default: the built-ins. */
  skills?: readonly BoxSkillSpec[];
}

// ---- context.json: the SessionStart level line without a herdr pane ---------------------------------------------

/** What session-start.mjs needs to print the same level line a local pane gets from `/api/mcp/hierarchy`. */
export interface CloudContext {
  level: 'workspace' | 'project' | 'worker';
  /** The Workspace's name, as the line shows it. */
  workspace: string;
  /** The parent's id (the Workspace id for a Project, the Project for a Worker). */
  parent?: string;
  /** The skill the line names (`shephrd-project`, …), recorded for the agent and the tests. */
  skill?: string;
  /** For a Workspace agent's line: Projects counting itself, as `/api/mcp/hierarchy` returns them. */
  projects?: number;
}

const LEVELS = new Set(['workspace', 'project', 'worker']);
const ID_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `context.json`'s text: validated and length-capped (it is read inside the box, but comes from the Mac). */
export function contextJson(c: CloudContext = { level: 'project', workspace: '' }): string {
  if (!LEVELS.has(c.level)) throw new PreworkInputError(`bad level ${JSON.stringify(String(c.level).slice(0, 20))}`);
  const out: Record<string, unknown> = { v: 1, level: c.level, workspace: String(c.workspace ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, 80) };
  if (c.parent !== undefined) {
    if (!ID_RE.test(c.parent)) throw new PreworkInputError('bad parent id');
    out.parent = c.parent;
  }
  if (c.skill !== undefined) {
    if (!SKILL_NAME_RE.test(c.skill)) throw new PreworkInputError('bad skill name');
    out.skill = c.skill;
  }
  if (c.projects !== undefined) out.projects = Math.max(1, Math.min(Math.floor(Number(c.projects)) || 1, 1000));
  return JSON.stringify(out);
}

// ---- The shephrd plugin and the pinned skills, fresh at every spawn ---------------------------------------------
// Every `rm -rf` in these scripts names a literal path or a `${var:?}` (which aborts when empty); prework.test.ts
// walks every generated script and fails on anything else.

/** Where prework unpacks the plugin (and its marketplace file) before installing it. Outside the checkout the agent edits. */
export const PLUGIN_DIR = '/data/shephrd-plugin';
/** Where the plugin comes from when the Session's repo isn't Shephrd itself: Shephrd's default branch. */
export const PLUGIN_REPO = 'makerdock/shephrd';

/**
 * Bash that reinstalls the shephrd plugin from `origin/<base>` of the freshly fetched checkout when the repo carries it
 * (Shephrd's own repo), otherwise from a shallow clone of `PLUGIN_REPO`, so every box runs the plugin from the base
 * branch, not whatever the snapshot baked. Defines and calls `refresh_plugin`; a failure only warns (the snapshot's
 * plugin, if any, stays), so prework never fails over it. Same marketplace and plugin names as the snapshot
 * (`cloud-snapshot.ts`): marketplace `shephrd` from a directory, plugin `shephrd@shephrd`. Runs in the checkout.
 */
export function pluginRefreshScript(base: string): string {
  if (!REF_RE.test(base) || base.startsWith('-')) throw new PreworkInputError(`bad base ${JSON.stringify(base)}`);
  const tmp = `${PLUGIN_DIR}.tmp`;
  return `${GIT_RETRY_SCRIPT}refresh_plugin() {
  rm -rf '${tmp}' && mkdir -p '${tmp}' || return 1
  if git cat-file -e 'origin/${base}:plugins/claude-code/.claude-plugin/plugin.json' 2>/dev/null && git cat-file -e 'origin/${base}:.claude-plugin/marketplace.json' 2>/dev/null; then
    git archive 'origin/${base}' .claude-plugin plugins/claude-code | tar -x -C '${tmp}' || return 1
  else
    local ce; ce=$(mktemp)
    gh_retry "$ce" git clone --quiet --depth 1 'https://github.com/${PLUGIN_REPO}.git' '${tmp}/.src' || { cat "$ce" >&2; rm -f "$ce"; return 1; }
    rm -f "$ce"
    git -C '${tmp}/.src' archive HEAD .claude-plugin plugins/claude-code | tar -x -C '${tmp}' || return 1
    rm -rf '${tmp}/.src'
  fi
  rm -rf '${PLUGIN_DIR}' && mv '${tmp}' '${PLUGIN_DIR}' || return 1
  claude plugin uninstall shephrd@shephrd >/dev/null 2>&1 || true
  claude plugin marketplace remove shephrd >/dev/null 2>&1 || true
  claude plugin marketplace add '${PLUGIN_DIR}' >/dev/null 2>&1 || return 1
  claude plugin install shephrd@shephrd >/dev/null 2>&1 || return 1
}
if refresh_plugin; then echo 'plugin: shephrd refreshed from the base branch' >&2; else echo 'warning: the shephrd plugin did not refresh; the snapshot one (if any) stays' >&2; fi
`;
}

/** A skill a cloud box gets, pinned to one commit of its source repo. */
export interface PinnedSkill {
  name: string;
  /** `owner/repo` on GitHub. */
  repo: string;
  /** A full commit SHA: what is installed never moves under a box. */
  ref: string;
  /** The skill's folder in that repo (holds SKILL.md). */
  path: string;
}

/**
 * The skills a cloud box gets beyond the plugin's own (shephrd-project, shephrd-workspace). Pinned: bump a `ref` to
 * update one. `cloud-snapshot.ts` bakes them into the snapshot and prework re-checks the pin at every spawn.
 */
export const CLOUD_SKILLS: readonly PinnedSkill[] = [
  { name: 'fleet-dispatch', repo: 'makerdock/fleet-skills', ref: 'ef824ab8d82b7775f9b7a7fd6cee27265da13144', path: 'fleet-dispatch' },
  { name: 'fleet-task', repo: 'makerdock/fleet-skills', ref: 'ef824ab8d82b7775f9b7a7fd6cee27265da13144', path: 'fleet-task' },
  // Renamed upstream after this commit (to-tickets); pinned to the last commit that has to-issues.
  { name: 'to-issues', repo: 'mattpocock/skills', ref: 'c5a4a8c2e966e28628f56d1bfef07f401d399df0', path: 'skills/engineering/to-issues' },
];

/**
 * Skills that live in this repo's plugin folder (`plugins/claude-code/skills/<name>`), the single source. The plugin
 * refresh already ships them as `shephrd:<name>`; `pluginSkillsInstallScript` also makes the bare `<name>` resolve in a
 * box (the playbook and briefs say "plan-lens"), as a symlink to the same files. Local Sessions get the same link from
 * `skills/builtin-link.ts`.
 */
export const PLUGIN_SKILLS: readonly string[] = ['plan-lens', 'awwwards'];

/**
 * Never in a box, whatever the allowlist says: they need the Mac (simulators, the screen, App Store Connect), an LSP the
 * box doesn't run, or an account the box must not hold.
 */
export const DENIED_SKILLS: readonly RegExp[] = [/^composio/, /^swift-lsp$/, /^simfleet/, /^asc-/, /^gui-automation$/];

export const isDeniedSkill = (name: string) => DENIED_SKILLS.some((re) => re.test(name));

const SHA_RE = /^[0-9a-f]{40}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const SKILL_PATH_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
/** The largest tarball a box gets inside its prework script (a skill from a workspace copy, not a git repo). */
export const MAX_SKILL_TAR_BYTES = 1024 * 1024;

/** What a box gets for one skill: a pin it fetches itself, or a tarball of the reviewed store folder (`skills/cloud-spec.ts`). */
export type BoxSkill = PinnedSkill & { treeSha?: string };
export type BoxSkillSpec = BoxSkill | { name: string; hash: string; tarPath: string };

/** The built-ins as specs, the default for a caller (the snapshot build) that has no registry. */
export const builtinSkillSpecs = (): BoxSkill[] => CLOUD_SKILLS.map((s) => ({ ...s }));

/**
 * The hash check a box runs on an unpacked tarball: `skills/hash.ts computedHash` in node (sorted paths, SHA-256 over
 * `path \0 length \0 content`, CRLF→LF in text files, same exclusions), refusing links and special files. Has no
 * single quote: it travels inside bash's single quotes. `skills.test.ts`-style cross-check lives in prework.test.ts.
 */
const BOX_HASH_JS = `const fs=require("fs"),path=require("path"),c=require("crypto");
const files=[];
(function walk(d,p){for(const e of fs.readdirSync(d,{withFileTypes:true})){const a=path.join(d,e.name);
if(e.isDirectory()){if([".git","__pycache__","__pypackages__"].includes(e.name))continue;walk(a,p+e.name+"/");}
else if(e.isFile()){if(e.name==="metadata.json")continue;files.push({p:Buffer.from(p+e.name),b:fs.readFileSync(a)});}
else throw new Error("not a plain file: "+a);}})(process.argv[1],"");
files.sort((x,y)=>Buffer.compare(x.p,y.p));
const h=c.createHash("sha256");
for(const f of files){let b=f.b;if(!b.includes(0)&&b.includes("\\r\\n"))b=Buffer.from(b.toString("latin1").replaceAll("\\r\\n","\\n"),"latin1");
h.update(f.p);h.update("\\0");h.update(String(b.length));h.update("\\0");h.update(b);}
if(!fs.existsSync(path.join(process.argv[1],"SKILL.md"))||h.digest("hex")!==process.argv[2])process.exit(1);`;

/**
 * Bash that installs each skill into `~/.claude/skills/<name>` and mirrors it into `~/.agents/skills/<name>` (Codex,
 * Devin and OpenCode read that root) unless it is already there at that pin (a `.shephrd-pin` file). A git skill is
 * fetched by its full commit SHA and refused when `FETCH_HEAD:<path>` isn't the reviewed `treeSha`; a tarball skill
 * arrives base64 on stdin and is refused unless it hashes to the reviewed content hash. A denied, malformed, oversized
 * or failing skill warns and is skipped: nothing here ever fails prework, and no credential is in the script.
 */
export function skillsInstallScript(skills: readonly BoxSkillSpec[] = builtinSkillSpecs()): string {
  const lines = [
    'sync_agents() {',
    '  local name="$1"',
    '  [ "$(cat "$HOME/.agents/skills/$name/.shephrd-pin" 2>/dev/null)" = "$(cat "$HOME/.claude/skills/$name/.shephrd-pin" 2>/dev/null)" ] && return 0',
    '  mkdir -p "$HOME/.agents/skills" && rm -rf "$HOME/.agents/skills/${name:?}" && cp -a "$HOME/.claude/skills/$name" "$HOME/.agents/skills/$name"',
    '}',
    'place_skill() {',
    '  local name="$1" src="$2" pin="$3"',
    '  mkdir -p "$HOME/.claude/skills" && rm -rf "$HOME/.claude/skills/${name:?}" && mv "$src" "$HOME/.claude/skills/$name" && echo "$pin" > "$HOME/.claude/skills/$name/.shephrd-pin" && sync_agents "$name"',
    '}',
    'install_skill() {',
    '  local name="$1" repo="$2" ref="$3" path="$4" tree="$5" pin t ok ef',
    '  pin="$repo@$ref"; [ -n "$tree" ] && pin="$pin#$tree"',
    '  [ "$(cat "$HOME/.claude/skills/$name/.shephrd-pin" 2>/dev/null)" = "$pin" ] && { sync_agents "$name"; return $?; }',
    '  t=$(mktemp -d) || return 1; ef=$(mktemp)',
    '  git -C "$t" init --quiet && gh_retry "$ef" git -C "$t" fetch --quiet --depth 1 "https://github.com/$repo.git" "$ref" </dev/null && { [ -z "$tree" ] || [ "$(git -C "$t" rev-parse "FETCH_HEAD:$path")" = "$tree" ]; } && mkdir "$t/x" && git -C "$t" archive FETCH_HEAD "$path" | tar -x -C "$t/x" && [ -f "$t/x/$path/SKILL.md" ] || { cat "$ef" >&2; rm -f "$ef"; rm -rf "${t:?}"; return 1; }',
    '  rm -f "$ef"; place_skill "$name" "$t/x/$path" "$pin"; ok=$?; rm -rf "${t:?}"; return $ok',
    '}',
    'install_tar_skill() {',
    '  local name="$1" hash="$2" t ok',
    '  [ "$(cat "$HOME/.claude/skills/$name/.shephrd-pin" 2>/dev/null)" = "tar@$hash" ] && { cat >/dev/null; sync_agents "$name"; return $?; }',
    '  t=$(mktemp -d) || return 1',
    `  mkdir "$t/x" && base64 -d | tar -x --no-same-owner -C "$t/x" && node -e '${BOX_HASH_JS}' "$t/x" "$hash" || { rm -rf "\${t:?}"; return 1; }`,
    '  place_skill "$name" "$t/x" "tar@$hash"; ok=$?; rm -rf "${t:?}"; return $ok',
    '}',
  ];
  const warn = (name: string, why: string) => lines.push(`echo 'warning: skill ${SKILL_NAME_RE.test(name) ? name : '(bad name)'} not installed: ${why}' >&2`);
  for (const s of skills) {
    const name = String(s.name);
    if (!SKILL_NAME_RE.test(name)) { warn(name, 'bad name'); continue; }
    if (isDeniedSkill(name)) { warn(name, 'denied in cloud boxes'); continue; }
    if ('tarPath' in s) {
      if (!HASH_RE.test(s.hash)) { warn(name, 'bad hash'); continue; }
      let tar: Buffer;
      try {
        if (fs.statSync(s.tarPath).size > MAX_SKILL_TAR_BYTES) { warn(name, 'larger than 1 MB'); continue; }
        tar = fs.readFileSync(s.tarPath);
      } catch { warn(name, 'its content is not readable'); continue; }
      lines.push(`printf %s '${tar.toString('base64')}' | install_tar_skill '${name}' '${s.hash}' && echo 'skill: ${name}' >&2 || echo 'warning: skill ${name} did not install' >&2`);
      continue;
    }
    if (!REPO_RE.test(s.repo) || s.repo.split('/').some((x) => /^\.+$/.test(x))) { warn(name, 'bad repo'); continue; }
    if (!SHA_RE.test(s.ref)) { warn(name, 'ref is not a full commit SHA'); continue; }
    if (s.treeSha !== undefined && !SHA_RE.test(s.treeSha)) { warn(name, 'bad tree sha'); continue; }
    if (!SKILL_PATH_RE.test(s.path) || s.path.split('/').some((x) => /^\.+$/.test(x))) { warn(name, 'bad path'); continue; }
    lines.push(`install_skill '${name}' '${s.repo}' '${s.ref}' '${s.path}' '${s.treeSha ?? ''}' && echo 'skill: ${name}' >&2 || echo 'warning: skill ${name} did not install' >&2`);
  }
  return `${GIT_RETRY_SCRIPT}${lines.join('\n')}\n`;
}

/**
 * Bash that links each `PLUGIN_SKILLS` skill from the freshly refreshed plugin folder into `~/.claude/skills/<name>` and
 * `~/.agents/skills/<name>` (Codex, Devin, OpenCode). A symlink, not a copy: one set of files, the exec bit of
 * `scripts/build.py` kept, and it follows the plugin at every spawn. Runs after `pluginRefreshScript`; a skill whose
 * folder is not there (the refresh failed and the snapshot has none) warns and is skipped. Never fails prework.
 */
export function pluginSkillsInstallScript(names: readonly string[] = PLUGIN_SKILLS): string {
  const lines = [
    'link_plugin_skill() {',
    `  local name="$1" src='${PLUGIN_DIR}/plugins/claude-code/skills'/"$1"`,
    '  [ -f "$src/SKILL.md" ] || return 1',
    '  mkdir -p "$HOME/.claude/skills" "$HOME/.agents/skills" || return 1',
    '  rm -rf "$HOME/.claude/skills/${name:?}" "$HOME/.agents/skills/${name:?}" && ln -s "$src" "$HOME/.claude/skills/$name" && ln -s "$src" "$HOME/.agents/skills/$name"',
    '}',
  ];
  for (const name of names) {
    if (!SKILL_NAME_RE.test(name)) { lines.push("echo 'warning: plugin skill (bad name) not linked' >&2"); continue; }
    lines.push(`link_plugin_skill '${name}' && echo 'skill: ${name} (plugin)' >&2 || echo 'warning: plugin skill ${name} not linked' >&2`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Bash that makes sure the tools prework and the mirror pane need are on the box, installing what's missing: tmux
 * (apt-get, dnf, apk or brew, with sudo when not root) and Claude Code (npm). A box made from the snapshot has both and
 * this is two `command -v` checks; a box made from a bare template (no `SHEPHRD_CLOUD_SNAPSHOT`) gets them here instead
 * of failing later with "tmux: command not found". Still missing after that → a clear error and exit 4.
 */
export function ensureToolsScript(): string {
  return `ensure_tmux() {
  command -v tmux >/dev/null 2>&1 && return 0
  echo 'prework: tmux is missing; installing it' >&2
  local sudo=''
  if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then sudo='sudo -n'; fi
  if command -v apt-get >/dev/null 2>&1; then
    $sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null && $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tmux >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    $sudo dnf install -y -q tmux >/dev/null
  elif command -v apk >/dev/null 2>&1; then
    $sudo apk add --quiet tmux >/dev/null
  elif command -v brew >/dev/null 2>&1; then
    brew install --quiet tmux >/dev/null
  fi
  command -v tmux >/dev/null 2>&1
}
ensure_claude() {
  command -v claude >/dev/null 2>&1 && return 0
  echo 'prework: Claude Code is missing; installing it' >&2
  if command -v npm >/dev/null 2>&1; then npm install -g --silent @anthropic-ai/claude-code >/dev/null 2>&1 || true; fi
  hash -r
  command -v claude >/dev/null 2>&1
}
ensure_python() {
  command -v python3 >/dev/null 2>&1 && return 0
  echo 'prework: python3 is missing; installing it (plan-lens needs it)' >&2
  local sudo=''
  if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then sudo='sudo -n'; fi
  if command -v apt-get >/dev/null 2>&1; then
    $sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null && $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    $sudo dnf install -y -q python3 >/dev/null
  elif command -v apk >/dev/null 2>&1; then
    $sudo apk add --quiet python3 >/dev/null
  elif command -v brew >/dev/null 2>&1; then
    brew install --quiet python3 >/dev/null
  fi
  command -v python3 >/dev/null 2>&1
}
ensure_tmux || { echo 'prework: tmux is not installed and could not be installed (no apt-get, dnf, apk or brew that worked); build the box from the Shephrd snapshot (npm run cloud:snapshot)' >&2; exit 4; }
ensure_claude || { echo 'prework: Claude Code is not installed and npm could not install it; build the box from the Shephrd snapshot (npm run cloud:snapshot)' >&2; exit 4; }
ensure_python || echo 'warning: python3 is missing and could not be installed; plan-lens build.py will not run' >&2
`;
}

/**
 * What git's stderr says about a failed GitHub probe. ERE sources (for `grep -E` in the box) shared with the TS
 * classifier below, so the shell and the tests cannot drift. No single quote in any of them: they go in a shell literal.
 */
export const GIT_AUTH_ERE = "could not read (Username|Password)|Authentication failed|Permission denied|Invalid username or password|(^|[^0-9])40[13]([^0-9]|$)";
/** A GitHub 5xx in git's words ("The requested URL returned error: 502"). Never matches a 4xx, so auth and not-found are not retried. */
export const GIT_5XX_ERE = '(returned error|error|status|HTTP/[0-9.]+|HTTP code)[: ]+5[0-9][0-9]([^0-9]|$)';
/** A network failure in git's or curl's words (DNS, connect, reset). Retried like a 5xx; TLS-certificate and auth errors are not in it. */
export const GIT_NET_ERE = 'Could not resolve host|Temporary failure in name resolution|Failed to connect|Connection (timed out|refused|reset)|Operation timed out|Network is unreachable|early EOF|RPC failed|gnutls_handshake';
/** The line `net_diag` prints on stderr. `lifecycle.ts` pins it into the failure reason, so the 6-line slice cannot cut it. */
export const NET_DIAG_PREFIX = 'prework-net:';
/**
 * Bash: `gh_retry ERRFILE cmd args…` runs `cmd` with its stderr in ERRFILE and, only when that stderr is a GitHub 5xx or a
 * DNS/connect error (never auth, never a 4xx), runs it again: up to 4 attempts, sleeping 2, 4, 8 s plus 0-1 s of jitter,
 * and no new attempt once 30 s (`SHEPHRD_GIT_RETRY_CAP`) have passed. `SHEPHRD_GIT_RETRY_SLEEP` fixes the sleep (tests: 0).
 * The status is the last run's, ERRFILE holds the last run's stderr. `git_retry_5xx` is the old name.
 *
 * `net_diag` prints ONE stderr line about the box's network for a final failure: the DNS answer for github.com,
 * resolv.conf nameservers and search domain, the NAMES of the proxy variables (never values), and curl's status line and
 * timings. Only the status/error line of `curl -v` is kept (its header lines would carry credentials). Never fails.
 */
export const GIT_RETRY_SCRIPT = `gh_retry() {
  local errf="$1" rc=0 n=1 delay=2 wait why step start=$SECONDS; shift
  while :; do
    rc=0; "$@" 2>"$errf" || rc=$?
    [ "$rc" = 0 ] && return 0
    if [ "$n" -ge 4 ] || grep -qiE '${GIT_AUTH_ERE}' "$errf" || ! grep -qiE '${GIT_5XX_ERE}|${GIT_NET_ERE}' "$errf"; then return "$rc"; fi
    wait=$(( delay + RANDOM % 2 ))
    if [ $(( SECONDS - start + wait )) -gt "\${SHEPHRD_GIT_RETRY_CAP:-30}" ]; then return "$rc"; fi
    why=$(grep -oiE '${GIT_5XX_ERE}' "$errf" | grep -oE '5[0-9][0-9]' | head -n 1 || true); [ -n "$why" ] && why="HTTP $why" || why=$(grep -oiE '${GIT_NET_ERE}' "$errf" | head -n 1 || true)
    step=git; for a in "$@"; do case "$a" in clone|fetch|ls-remote) step="git $a"; break;; esac; done
    echo "prework: $step: GitHub unreachable (\${why:-network error}); retry $n of 3 in \${SHEPHRD_GIT_RETRY_SLEEP:-$wait}s" >&2
    sleep "\${SHEPHRD_GIT_RETRY_SLEEP:-$wait}"
    n=$((n + 1)); delay=$((delay * 2))
  done
}
git_retry_5xx() { gh_retry "$@"; }
net_diag() {
  local dns ns search proxy cf st tm
  dns=$(getent hosts github.com 2>/dev/null | awk 'NR==1{print $1}' || true); dns="github.com->\${dns:-FAIL}"
  ns=$(awk '$1=="nameserver"{printf "%s%s", (n++?",":""), $2}' /etc/resolv.conf 2>/dev/null || true)
  search=$(awk '$1=="search"||$1=="domain"{print $2; exit}' /etc/resolv.conf 2>/dev/null || true)
  proxy=$(compgen -e 2>/dev/null | grep -iE '^(http|https|all|no)_proxy$' | paste -sd, - || true)
  cf=$(mktemp); tm=$(curl -sv --max-time 10 -o /dev/null -w 'dns=%{time_namelookup}s connect=%{time_connect}s tls=%{time_appconnect}s total=%{time_total}s' https://github.com 2>"$cf" || true)
  st=$(tr -d '\\r' <"$cf" | grep -m1 -E '^< HTTP/|Could not resolve host|Failed to connect|SSL|Connection (timed out|refused|reset)|Operation timed out' | cut -c1-100 || true)
  rm -f "$cf"
  echo "${NET_DIAG_PREFIX} $(printf '%s' "dns=$dns ns=\${ns:-none} search=\${search:-none} proxy=\${proxy:-none} curl=\${st:-no answer} $tm" | sed -E 's#//[^/@ ]*@#//[redacted]@#g')" >&2 || true
}
`;
export const GIT_TLS_ERE = 'SSL certificate problem|unable to get (local )?issuer|certificate verify failed|certificate signer not trusted|server verification failed|self[- ]signed certificate';

export type GitProbeKind = 'auth' | 'tls' | 'other';

/** Classify git's stderr from the GitHub probe. Auth wins: missing credentials are never reported as a certificate problem. */
export function classifyGitProbeError(stderr: string): GitProbeKind {
  if (new RegExp(GIT_AUTH_ERE, 'i').test(stderr)) return 'auth';
  if (new RegExp(GIT_TLS_ERE, 'i').test(stderr)) return 'tls';
  return 'other';
}

/**
 * Bash: set up git's GitHub credential helper (`gh auth setup-git`) before anything talks to GitHub. The helper hands git
 * the box's `GH_TOKEN` Secret (a placeholder the egress proxy swaps). The snapshot has it baked in, but a box built from
 * the bare template does not, and the probe in `ensureGitTlsScript` then died with "could not read Username". Idempotent;
 * best effort (a missing `gh` shows up as the auth message of the probe). No credential in the script.
 */
export function ensureGitAuthScript(): string {
  return `gh auth setup-git >/dev/null 2>&1 || true
`;
}

/**
 * Bash: before the first `git clone` / `git fetch`, check that git can reach GitHub, and say why when it cannot. The
 * failure is classified from git's stderr (`classifyGitProbeError`):
 * - auth (no credentials, 401/403): no CA refresh, exit 5 naming the GitHub Secret (`secretName`, a name, never a value);
 * - tls (a network whose CA isn't in git's bundle: "certificate signer not trusted"): refresh the CA store
 *   (`update-ca-certificates`, `sudo -n` when not root); point git at a system bundle (`http.sslCAInfo`, kept for the push
 *   later); still failing: exit 5 saying to add the CA to the snapshot. Never turns verification off;
 * - other (DNS, timeout): exit 5 with git's own words, no CA advice.
 * `repo` is `owner/repo` (already checked by `repoDir`).
 */
export function ensureGitTlsScript(repo: string, secretName = 'GH_TOKEN'): string {
  if (!REPO_RE.test(repo)) throw new PreworkInputError(`bad repo ${JSON.stringify(repo)}`);
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(secretName)) throw new PreworkInputError(`bad secret name ${JSON.stringify(secretName)}`);
  return `${GIT_RETRY_SCRIPT}git_probe_kind() {
  if grep -qiE '${GIT_AUTH_ERE}' "$1"; then echo auth; elif grep -qiE '${GIT_TLS_ERE}' "$1"; then echo tls; else echo other; fi
}
ensure_git_tls() {
  local url='https://github.com/${repo}.git' err kind; err=$(mktemp)
  if git_retry_5xx "$err" git ls-remote --exit-code "$url" HEAD >/dev/null; then rm -f "$err"; return 0; fi
  kind=$(git_probe_kind "$err")
  if [ "$kind" = auth ]; then
    echo "prework: git has no GitHub credentials in this box (git said: $(tail -n 1 "$err" | cut -c1-200)). This is an authentication problem, not a certificate one: the Instabox Secret ${secretName} must be attached to the box with the hosts github.com and api.github.com, and 'gh auth setup-git' must have run." >&2
    rm -f "$err"; return 1
  fi
  if [ "$kind" = other ]; then
    net_diag
    echo "prework: git cannot reach GitHub over HTTPS (git said: $(tail -n 1 "$err" | cut -c1-300)). Not a certificate or credentials error: check the box's network." >&2
    rm -f "$err"; return 1
  fi
  echo "prework: git cannot verify github.com's certificate ($(tail -n 1 "$err" | cut -c1-200)); trying to refresh the CA store" >&2
  if command -v update-ca-certificates >/dev/null 2>&1; then
    if [ "$(id -u)" = 0 ]; then update-ca-certificates >/dev/null 2>&1 || true; else sudo -n update-ca-certificates >/dev/null 2>&1 || true; fi
    if git ls-remote --exit-code "$url" HEAD >/dev/null 2>"$err"; then rm -f "$err"; return 0; fi
  fi
  for bundle in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
    [ -s "$bundle" ] || continue
    if GIT_SSL_CAINFO="$bundle" git ls-remote --exit-code "$url" HEAD >/dev/null 2>"$err"; then
      git config --global http.sslCAInfo "$bundle"; echo "prework: git now trusts $bundle" >&2; rm -f "$err"; return 0
    fi
  done
  echo "prework: git cannot verify github.com's certificate in this box (last error: $(tail -n 1 "$err" | cut -c1-300)). The box's network presents a CA that its certificate store does not trust; add that CA to the box snapshot (npm run cloud:snapshot). Verification is not turned off." >&2
  rm -f "$err"; return 1
}
ensure_git_tls || exit 5
`;
}

/** Bash: record in the box whether it got NoMac's key (`ok`, or `missing: <reason>`, base64 so no quoting can break it). Never the key. */
export function nomacStatusScript(reason: string | null | undefined): string {
  const line = reason ? `missing: ${reason.replace(/\s+/g, ' ').slice(0, 400)}` : 'ok';
  return `echo '${b64(line)}' | base64 -d > "$HOME/.shephrd/nomac-status"\n`;
}

/** A start's setup without its brief: everything `prepareScript` can do while the brief is still being written. */
export type PrepareInput = Omit<PreworkInput, 'brief'>;

/** Bash: `mark <name>` prints `SHEPHRD_STAGE <name> <ms since the last mark>` (0 on a bash without EPOCHREALTIME). Read by `parseStages`. */
const MARK = `now_us() { local n=\${EPOCHREALTIME:-0}; echo "\${n/[.,]/}"; }
mark() { local n; n=$(now_us); echo "SHEPHRD_STAGE $1 $(( (n - last_mark) / 1000 ))"; last_mark=$n; }
last_mark=$(now_us)
`;

/** The setup script's own timings, from its stdout. */
export function parseStages(stdout: string): { name: string; ms: number }[] {
  return [...stdout.matchAll(/^SHEPHRD_STAGE ([a-z-]{1,20}) (\d{1,9})$/gm)].map((m) => ({ name: `box.${m[1]}`, ms: Number(m[2]) }));
}

/** The setup body: tools, repo and branch, dependencies, plugin, skills, settings. Needs no brief and starts no agent. */
function prepareBody(input: PrepareInput): string {
  const dir = repoDir(input.repo);
  if (!BRANCH_RE.test(input.branch)) throw new PreworkInputError(`bad branch ${JSON.stringify(input.branch)}`);
  if (!REF_RE.test(input.base) || input.base.startsWith('-')) throw new PreworkInputError(`bad base ${JSON.stringify(input.base)}`);
  return `set -euo pipefail
export GIT_TERMINAL_PROMPT=0
${GIT_RETRY_SCRIPT}${MARK}${ensureToolsScript()}${ensureNomacScript()}mkdir -p "$HOME/.shephrd" ${WORK_ROOT}
${nomacStatusScript(input.nomacReason)}${boxEnvScript()}${ensureGitAuthScript()}mark tools
# The snapshot's clone: a fetch that works is the proof that git reaches GitHub, so the probe runs only when it doesn't.
if ! { [ -d '${dir}/.git' ] && git -C '${dir}' fetch --quiet origin 2>/dev/null; }; then
${ensureGitTlsScript(input.repo, input.githubSecret)}if [ ! -d '${dir}/.git' ]; then
  gh auth setup-git >/dev/null 2>&1 || true
  ce=$(mktemp); rc=0
  git_retry_5xx "$ce" git clone --quiet 'https://github.com/${input.repo}.git' '${dir}' || rc=$?
  cat "$ce" >&2; rm -f "$ce"; [ "$rc" = 0 ] || { net_diag; exit "$rc"; }
else
  ce=$(mktemp); rc=0
  ( cd '${dir}' && git_retry_5xx "$ce" git fetch --quiet origin ) || rc=$?
  cat "$ce" >&2; rm -f "$ce"; [ "$rc" = 0 ] || { net_diag; exit "$rc"; }
fi
fi
cd '${dir}'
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
mark git
${depsScript(input.backgroundDeps !== false)}mark deps
echo '${b64(RELAY_HOOK_JS)}' | base64 -d > "$HOME/.shephrd/relay-guard" && chmod 0755 "$HOME/.shephrd/relay-guard"
echo '${b64(KILL_GUARD_JS)}' | base64 -d > "$HOME/.shephrd/kill-guard" && chmod 0755 "$HOME/.shephrd/kill-guard"
echo '${b64(contextJson(input.context))}' | base64 -d > "$HOME/.shephrd/context.json"
: > "$HOME/.shephrd/outbox.jsonl"
rm -rf "$HOME/.shephrd/inbox" "$HOME/.shephrd/pending" && mkdir -p "$HOME/.shephrd/inbox"
# The plugin (four claude CLI runs) and the pinned skills write different folders, so they go side by side.
{
${pluginRefreshScript(input.base)}${pluginSkillsInstallScript()}} &
plugin_job=$!
${skillsInstallScript(input.skills)}wait "$plugin_job" || true
mark plugin-skills
# After the plugin: \`claude plugin\` writes these two files as well.
node -e '
const fs = require("fs"), p = require("os").homedir() + "/.claude.json";
let j = {}; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
j.hasCompletedOnboarding = true;
j.projects = j.projects || {};
j.projects[process.argv[1]] = Object.assign({}, j.projects[process.argv[1]], { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true });
fs.writeFileSync(p, JSON.stringify(j, null, 2));
// The one-time "Bypass Permissions mode" confirmation: the snapshot accepts it (cloud-snapshot.ts); a box from a bare
// template would otherwise sit on that screen and never read its brief.
const sd = require("os").homedir() + "/.claude", s = sd + "/settings.json";
fs.mkdirSync(sd, { recursive: true });
let t = {}; try { t = JSON.parse(fs.readFileSync(s, "utf8")); } catch {}
t.skipDangerousModePermissionPrompt = true;
t.env = Object.assign({}, t.env, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }, JSON.parse(process.argv[2]));
// The gate that keeps the agent shell off a half-installed node_modules (depsScript).
const gate = require("os").homedir() + "/.shephrd/deps-gate";
t.hooks = t.hooks || {};
t.hooks.PreToolUse = (t.hooks.PreToolUse || []).filter((x) => !JSON.stringify(x).includes("/.shephrd/deps-gate")).concat({ matcher: "Bash|Monitor", hooks: [{ type: "command", command: JSON.stringify(gate), timeout: ${DEPS_HOOK_TIMEOUT_S} }] });
// Relay Phase 1 (relay-hook.ts): no spawning agents from a box. The deny floor holds in bypass mode; the hook gives the reason.
const guard = require("os").homedir() + "/.shephrd/relay-guard";
t.permissions = Object.assign({}, t.permissions);
t.permissions.deny = [...new Set([...(t.permissions.deny || []), ...JSON.parse(process.argv[3])])];
t.hooks.PreToolUse = t.hooks.PreToolUse.filter((x) => !JSON.stringify(x).includes("/.shephrd/relay-guard")).concat({ matcher: process.argv[4], hooks: [{ type: "command", command: JSON.stringify(guard), timeout: 10 }] });
// No pkill -f that would also match the agents own command line (kill-guard.ts).
const kguard = require("os").homedir() + "/.shephrd/kill-guard";
t.hooks.PreToolUse = t.hooks.PreToolUse.filter((x) => !JSON.stringify(x).includes("/.shephrd/kill-guard")).concat({ matcher: "${KILL_GUARD_MATCHER}", hooks: [{ type: "command", command: JSON.stringify(kguard), timeout: 10 }] });
fs.writeFileSync(s, JSON.stringify(t, null, 2));
' '${dir}' '${JSON.stringify(BOX_ENV)}' '${JSON.stringify(RELAY_DENY)}' '${RELAY_HOOK_MATCHER}'
mark settings
`;
}

/** The last step: write the brief and start Claude Code in tmux with it as the first message. An existing tmux session is left alone. */
function launchBody(repo: string, brief: string): string {
  const dir = repoDir(repo);
  return `echo '${b64(brief)}' | base64 -d > "$HOME/.shephrd/brief.md"
if ! tmux has-session -t ${TMUX_SESSION} 2>/dev/null; then
  tmux new-session -d -s ${TMUX_SESSION} -x 200 -y 50 -c '${dir}' \\
    -e SHEPHRD_CLOUD=1 ${Object.entries(BOX_ENV).map(([k, v]) => `-e ${k}=${v}`).join(' ')} -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 -e DISABLE_TELEMETRY=1 -e DISABLE_ERROR_REPORTING=1 \\
    'claude --dangerously-skip-permissions "$(cat "$HOME/.shephrd/brief.md")"; exec bash -l'
fi
echo SHEPHRD_PREWORK_OK
`;
}

/**
 * Prepare the box for a Session and start Claude Code, in one exec: make sure tmux and Claude Code are there
 * (`ensureToolsScript`), fetch (or clone, when the snapshot didn't), create the branch from `origin/<base>`, start
 * `npm ci` in the background (`depsScript`), write `context.json`, reinstall the shephrd plugin from the base branch beside
 * the pinned skills (`pluginRefreshScript`, `pluginSkillsInstallScript`, `skillsInstallScript`), trust the folder for Claude
 * Code, then write the brief and start Claude Code in tmux with it as its first message. Idempotent enough to re-run after a
 * failed step: an existing branch is checked out, an existing tmux session is left alone.
 *
 * When the brief isn't written yet (enrichment is still running), `lifecycle.ts` sends the same two halves as two execs
 * instead: `prepareScript` at once, `launchScript` when the brief is there.
 */
export function preworkScript(input: PreworkInput): string {
  return `${prepareBody(input)}${launchBody(input.repo, input.brief)}`;
}

/** `preworkScript` up to, but not including, the brief and Claude Code. */
export function prepareScript(input: PrepareInput): string {
  return `${prepareBody(input)}echo SHEPHRD_PREWORK_OK
`;
}

/** The rest, for a box `prepareScript` finished in: the same shell env (tmux's server inherits it), the brief, Claude Code. */
export function launchScript(repo: string, brief: string): string {
  return `set -euo pipefail
export GIT_TERMINAL_PROMPT=0 PATH="$HOME/.local/bin:$PATH"
. "${BOX_ENV_FILE}"
${launchBody(repo, brief)}`;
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
/** Calls the plugin gave up waiting on, whose late replies the hooks deliver (plugins/claude-code/mcp/cloud-call.mjs). */
export const PENDING_DIR = '.shephrd/pending';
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

/**
 * Uncommitted files and commits not on the remote, in the Session's checkout, as one JSON line. Regenerated reports
 * (`docs/reports/cloud-parity.*`) don't count as work. Without `repo` (a box Shephrd has no record of) the checkout is
 * the first git repo under the work root.
 */
export function unpushedScript(repo?: string): string {
  const find = repo ? `cd '${repoDir(repo)}' 2>/dev/null` : `cd "$(dirname "$(ls -d ${WORK_ROOT}/*/.git 2>/dev/null | head -1)")" 2>/dev/null`;
  return `${find} || { echo '{"readable":false}'; exit 0; }
u=$(git status --porcelain -uall | grep -v -E ' "?docs/reports/cloud-parity\\.' | wc -l | tr -d ' ')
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
