/**
 * Build (or refresh) the base snapshot cloud Sessions start from. `npm run cloud:snapshot -w @shephrd/server -- <owner/repo>`
 *
 * Like a Codespaces prebuild: everything slow and secret-free goes in the snapshot (OS packages, tmux, Claude Code, gh,
 * the shephrd Claude Code plugin, the pinned skills (`CLOUD_SKILLS` in prework.ts; prework refreshes both at every
 * spawn), the repo cloned with its dependencies, Claude Code's onboarding and bypass-prompt settings), and nothing per user or per Session does. There is no "refresh" on Instabox: each run saves a new snapshot
 * `shephrd-base-<repo>-<yyyymmdd-hhmm>` and prints the `SHEPHRD_CLOUD_SNAPSHOT=` line to use. Old ones stay until you
 * `instabox snapshot rm` them.
 *
 * Secrets: the prep box gets only the GitHub Secret, by name, to clone a private repo; the box sees a placeholder and the
 * egress proxy swaps it on requests to github.com, so the real token never lands on its disk. It never runs
 * `claude /login` or `gh auth login`: Instabox snapshots keep saved sign-ins. The script checks for them before saving
 * and refuses if it finds any.
 *
 * Cost: one 2 vCPU / 4 GiB box for a few minutes (about $0.017/h), deleted at the end, also on failure.
 */
import { secretNames } from '../src/cloud/secrets.ts';
import { InstaboxProvider, runCli } from '../src/cloud/instabox.ts';
import { CLOUD_SKILLS, WORK_ROOT, repoDir, skillsInstallScript } from '../src/cloud/prework.ts';

const repo = process.argv[2];
/** Install the shephrd plugin from this ref instead of the default branch (to test a plugin change before it merges). */
const pluginRef = process.env.SHEPHRD_SNAPSHOT_PLUGIN_REF || '';
if (pluginRef && !/^[A-Za-z0-9._/-]{1,100}$/.test(pluginRef)) {
  console.error('bad SHEPHRD_SNAPSHOT_PLUGIN_REF');
  process.exit(2);
}
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error('usage: cloud-snapshot.ts <owner/repo>   e.g. makerdock/shephrd');
  process.exit(2);
}
const dir = repoDir(repo);
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2');
const snapshot = `shephrd-base-${repo.split('/')[1]!.toLowerCase()}-${stamp}`;

/** Runs in the prep box, on stdin. No credential in it. */
const setup = `set -euo pipefail
export GIT_TERMINAL_PROMPT=0 DEBIAN_FRONTEND=noninteractive
command -v tmux >/dev/null || (sudo apt-get update -qq && sudo apt-get install -y -qq tmux >/dev/null)
command -v python3 >/dev/null || (sudo apt-get update -qq && sudo apt-get install -y -qq python3 >/dev/null)
command -v claude >/dev/null || npm install -g --silent @anthropic-ai/claude-code
command -v gh >/dev/null || { echo 'gh is missing from the template' >&2; exit 1; }
gh auth setup-git
mkdir -p ${WORK_ROOT} "$HOME/.claude" "$HOME/.shephrd"
[ -d '${dir}/.git' ] || git clone --quiet 'https://github.com/${repo}.git' '${dir}'
cd '${dir}'
git fetch --quiet origin
[ -f package-lock.json ] && npm ci --silent --no-audit --no-fund || true
# The shephrd plugin: from this repo when it has it, so the box speaks the same outbox protocol as this checkout.
plugin_src='${dir}'
if [ -n '${pluginRef}' ]; then
  git fetch --quiet origin '${pluginRef}'
  rm -rf /data/shephrd-plugin && git worktree add --quiet --detach /data/shephrd-plugin FETCH_HEAD
  plugin_src=/data/shephrd-plugin
fi
if [ -d "$plugin_src/plugins/claude-code" ]; then
  claude plugin marketplace add "$plugin_src" >/dev/null 2>&1 || true
  claude plugin install shephrd@shephrd >/dev/null 2>&1 || echo 'warning: the shephrd plugin did not install; reports will not reach Shephrd' >&2
  claude plugin list 2>/dev/null | grep -q shephrd && echo 'plugin: shephrd installed' >&2
fi
# The pinned skills (CLOUD_SKILLS in prework.ts: ${CLOUD_SKILLS.map((x) => x.name).join(', ')}), baked in so prework's
# per-spawn pin check finds them and fetches nothing. Never composio, swift-lsp, simfleet, asc-* or gui-automation.
${skillsInstallScript()}node -e '
const fs = require("fs"), os = require("os");
const p = os.homedir() + "/.claude.json";
let j = {}; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
j.hasCompletedOnboarding = true;
fs.writeFileSync(p, JSON.stringify(j, null, 2));
const s = os.homedir() + "/.claude/settings.json";
let t = {}; try { t = JSON.parse(fs.readFileSync(s, "utf8")); } catch {}
t.skipDangerousModePermissionPrompt = true;
t.env = Object.assign({}, t.env, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
fs.writeFileSync(s, JSON.stringify(t, null, 2));
'
echo SHEPHRD_SNAPSHOT_SETUP_OK
`;

/** Refuse to save a snapshot holding a sign-in. Prints only what was found, never a value. */
const audit = `found=0
for f in "$HOME/.claude/.credentials.json" "$HOME/.config/gh/hosts.yml" "$HOME/.git-credentials" "$HOME/.ssh/id_rsa" "$HOME/.ssh/id_ed25519"; do
  if [ -s "$f" ]; then echo "sign-in file present: $f"; found=1; fi
done
if grep -q '"oauthAccount"' "$HOME/.claude.json" 2>/dev/null; then echo 'claude account in ~/.claude.json'; found=1; fi
[ "$found" = 0 ] && echo SHEPHRD_SNAPSHOT_CLEAN
`;

const p = new InstaboxProvider();
const names = secretNames();
console.log(`Creating a prep box for ${repo} (2 vCPU / 4 GiB)…`);
const box = await p.create({
  name: `shephrd-prep-${stamp}`,
  snapshot: null,
  template: process.env.SHEPHRD_CLOUD_TEMPLATE || 'agent-browser',
  vcpus: 2,
  memMib: 4096,
  env: {},
  secrets: [names.github],
  meta: { shephrd_prep: '1' },
  autoSuspendMin: 0,
  deleteAfterHours: 2,
});
let ok = false;
try {
  console.log(`Box ${box.id}: installing and cloning…`);
  const s = await p.exec(box.id, setup, { timeoutMs: 600_000 });
  if (s.code !== 0 || !s.stdout.includes('SHEPHRD_SNAPSHOT_SETUP_OK')) throw new Error(`setup failed (exit ${s.code}): ${s.stderr.trim().split('\n').slice(-8).join(' | ')}`);
  if (s.stderr.trim()) console.log(s.stderr.trim().split('\n').filter((l) => /^(warning|plugin:)/.test(l)).join('\n'));
  const a = await p.exec(box.id, audit, { timeoutMs: 60_000 });
  if (!a.stdout.includes('SHEPHRD_SNAPSHOT_CLEAN')) throw new Error(`refusing to snapshot a box with a saved sign-in:\n${a.stdout.trim()}`);
  console.log(`Saving snapshot ${snapshot}…`);
  const r = await runCli(['snapshot', 'save', box.id, '--name', snapshot, '--description', `shephrd cloud Session base for ${repo}`, '--json'], { timeoutMs: 15 * 60_000 });
  if (r.code !== 0) throw new Error(`snapshot save failed (exit ${r.code}): ${r.stderr.trim().slice(0, 400)}`);
  ok = true;
} finally {
  await p.remove(box.id).then(
    () => console.log(`Deleted prep box ${box.id}.`),
    (err) => console.error(`Couldn't delete prep box ${box.id}; delete it with \`instabox rm ${box.id} --yes\`: ${(err as Error).message}`),
  );
}
if (ok) console.log(`\nDone. Start cloud Sessions from it with:\n  SHEPHRD_CLOUD_SNAPSHOT=${snapshot}`);
