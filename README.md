# Shephrd

A native macOS app over your [herdr](https://herdr.dev) agent fleet, built on the
[fleet skills](../fleet-skills). It shows every conversation that herdr runs, arranged as a hierarchy:

```
Workspace (repo folder)            ── Workspace agent: the namespace-level supervisor, always the first tab
  └── Project (one feature / bug)  ── Project agent: a herdr tab; its plan (waves, todos, PRs) sits beside its chat
        └── Worker                 ── planner / task agents it spawned (fleet-planner, fleet-dispatch)
```

- **Conversations come from the source.** Claude Code agents are read from `~/.claude/projects/*/<session>.jsonl`,
  Codex agents from their rollouts in `~/.codex/sessions`, and OpenCode and Devin agents from their own SQLite. Every
  other harness shows its live terminal. You can type to any agent,
  Workers included.
- **Supervisors.** The Workspace agent can read every Project agent and Worker in its folder and send any Project agent
  a request. A Project agent reads its own Workers. Both use the `shephrd` MCP server, which the server scopes by the
  caller's herdr pane.
- **Calendar.** "Today with agents" holds alignment calls (voice interviews in which the agent asks the questions),
  reviews, and scheduled runs (a prompt sent at a set time, such as a nightly `fleet-sweep`). You or an agent can book them.

## Layout

```
server/            TypeScript backend (Express 5, Node 24 type stripping, no build) — forked from fleet-hq
packages/shared/   wire types shared by server and plugins; mirrored in Swift
mac/               SwiftUI app (Swift Package)
plugins/           claude-code (MCP + skills + hook), opencode, codex, devin, herdr
deploy/vps/        install.sh + cloud-init.yaml + herdr.service: Shephrd and herdr on a Linux VPS
docs/API.md        every HTTP route
docs/overview/     STRUCTURE_*.md per package
CONTEXT.md         glossary
```

## Run

```bash
npm install
npm run dev                     # server on http://127.0.0.1:4848
make -C mac run                 # build and open Shephrd.app  (add ARGS=--demo for fixture data)
npm run install:app             # optional: keep the server running at login (LaunchAgent)
npm run verify                  # one coverage pass: every herdr agent shown, every transcript loads (exit 0/1)
npm run watch                   # the same every 60 s; prints only changes and FAIL lines
```

`GET /api/audit` is what the app's coverage indicator (sidebar footer) reads. It walks herdr's raw snapshot and lists any
agent the model doesn't place, with the reason.

Plugins (optional, recommended):

```bash
claude plugin marketplace add ~/Documents/code/shephrd && claude plugin install shephrd@shephrd
plugins/opencode/install.sh
plugins/codex/install.sh    # Codex CLI: MCP server, skills, AGENTS.md section
plugins/devin/install.sh    # Devin CLI: MCP server, tool permission, skills
herdr plugin link plugins/herdr
```

## Deploying

The live server (LaunchAgent `dev.shephrd.server`) and `/Applications/Shephrd.app` run from a dedicated detached
worktree, `~/.shephrd/live-server`, that no Session owns. Closing a Session never takes the server down. Don't deploy from
a Session worktree or from the primary checkout. Settings → Updates in the Mac app does this from then on; by hand, to
redeploy the latest `main`:

```bash
cd ~/.shephrd/live-server && git fetch && git checkout --detach origin/main && npm ci && launchctl kickstart -k gui/$UID/dev.shephrd.server
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4848/api/state     # expect 200
# Mac app, from the same tree:
cd mac && ./scripts/bundle.sh && osascript -e 'tell application id "dev.shephrd.mac" to quit' \
  && rm -rf /Applications/Shephrd.app && ditto build/Shephrd.app /Applications/Shephrd.app && open /Applications/Shephrd.app \
  && rm -rf .build build
```

`kickstart -k` restarts the job but does not re-read the plist. After you edit the plist, run `launchctl bootout` and then
`launchctl bootstrap`. Running `npm run install:app` rewrites the plist without `SHEPHRD_LAN`, which turns off the phone
listener on :4849. To keep it, edit `ProgramArguments`/`WorkingDirectory` by hand instead.

## Deploying to a VPS

`deploy/vps/install.sh` turns a fresh Ubuntu 24.04 box (Debian 12 best effort) into a Shephrd server that keeps your
agents running with the Mac lid closed. It is idempotent: re-run it to upgrade, and a run with nothing to do changes
nothing. It installs:

- everything as **root**, so agents reach everything on the box: `loginctl enable-linger root`, so root's user units
  run without a login. A box installed earlier with a `shephrd` user is moved over on the next run (its server stopped
  and disabled, its `~/.shephrd` and token copied to root's when root has none; its herdr keeps running until you stop it);
- git, curl, build-essential, openssl, `gh`, `unattended-upgrades` (on), ufw, and Node 24 from NodeSource;
- herdr from `https://herdr.dev/install.sh`, running headless as the `herdr.service` user unit (`herdr server`);
- Claude Code (native installer), the `shephrd` Claude Code plugin, `herdr plugin link plugins/herdr`, and acpx
  (the npm CLI the orchestrator's acpx harness drives — docs/plans/orchestrator-harness.md); plus the Codex CLI and
  the `plugins/codex` wiring (shephrd MCP, skills, AGENTS.md), so spawned codex Sessions have their supervisor tools
  (sign-in is yours: `codex login` or copy `~/.codex/auth.json` over);
- this repo at `/root/shephrd` (`npm ci` only when `package-lock.json` changed), run by `shephrd.service` through
  `scripts/install-systemd.sh` (the Linux twin of `install-launchd.sh`) with `SHEPHRD_LAN=1` and the phone/Mac listener
  bound to the box's Tailscale address (`SHEPHRD_REMOTE_HOST`, `SHEPHRD_REMOTE=1`, `SHEPHRD_REMOTE_HOSTNAMES`);
- Tailscale, and ufw: deny incoming, allow :4849 and :22 on `tailscale0` only. Until Tailscale is up, 22 stays open
  and the script says so (`SHEPHRD_KEEP_PUBLIC_SSH=1` keeps it open after);
- the repos in `REPOS="owner/a owner/b"`, cloned with `gh repo clone` into `/root/code/`.

It ends with `npm run verify` and, on the first full install, `shephrd pair --scope full`: the QR code and link that pair
your Mac with this server.

How the Mac and iPhone switch between servers, what a paired device can do, and the threat model (a full token is
roughly a shell on the box): [docs/remote.md](docs/remote.md).

```bash
scp deploy/vps/install.sh root@<box>:/usr/local/sbin/shephrd-install
ssh -t root@<box> 'REPOS="owner/a owner/b" bash /usr/local/sbin/shephrd-install'
# later, on the box:
sudo bash /usr/local/sbin/shephrd-install             # upgrade (git pull + npm ci + restart, when there's anything new)
sudo bash /usr/local/sbin/shephrd-install --secrets   # rotate the Claude token, GitHub PAT or Tailscale key
shephrd pair --scope full                             # a new pairing code for another Mac (or --scope phone)
```

**Secrets** never go in argv or in cloud-init user-data. On a terminal the script asks for them without echo; otherwise
it reads `KEY=VALUE` lines from stdin (`sudo bash install.sh < secrets.env`):

| Key | What it's for |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | from `claude setup-token` on your Mac (or `ANTHROPIC_API_KEY` instead). Written to `/root/.config/shephrd/env` (0600), the `EnvironmentFile` of both `shephrd.service` (the Workspace agent) and `herdr.service` (its panes). |
| `GH_TOKEN` | a fine-grained PAT: `gh auth login --with-token` + `gh auth setup-git`. Clones the private repo and `REPOS`. |
| `TS_AUTHKEY` | a one-off, preauthorized Tailscale auth key, passed to `tailscale up --auth-key=file:/dev/stdin` (`TAILSCALE_SSH=1` adds `--ssh`). |

`deploy/vps/cloud-init.yaml` is the user-data for any provider: it only downloads the script and runs it without a
terminal, which installs everything that needs no secret, then you SSH in to finish. Its `INSTALL_URL` must be public; while
this repo is private, use the `scp` above instead.

Restarting `herdr.service` ends every pane, so the script never does it on an upgrade: after a token rotation or a changed
unit it tells you to `systemctl --user restart herdr` (as `shephrd`) when you choose. Logs: `journalctl --user -u shephrd`
and `-u herdr`, as `shephrd`.

**Testing it in a throwaway VM** (never a real VPS): `SHEPHRD_SRC=<a local checkout>` clones from that path instead of
GitHub (with `SHEPHRD_REF=<branch>`; a GitHub token is then optional), and `SHEPHRD_NO_TAILSCALE=1
SHEPHRD_REMOTE_HOST=<the VM's address>` skips Tailscale and opens :4849 on that interface only. With OrbStack:

```bash
orb create ubuntu:noble shephrd-vps-test
printf 'CLAUDE_CODE_OAUTH_TOKEN=dummy\n' | orb -m shephrd-vps-test -u root env SHEPHRD_SRC="$PWD" SHEPHRD_REF="$(git branch --show-current)" \
  SHEPHRD_NO_TAILSCALE=1 SHEPHRD_REMOTE_HOST="$(orb -m shephrd-vps-test hostname -I | awk '{print $1}')" bash "$PWD/deploy/vps/install.sh"
orb delete -f shephrd-vps-test
```

## Database

There's exactly one: SQLite at `~/.shephrd/shephrd.db`, through Node's built-in `node:sqlite`, with no server and no
dependency. It holds only what nothing else holds: reported Project plans, calendar meetings, alignment interviews, and
Group chat posts. herdr remains the source of truth for agents and tabs, and the harnesses remain the source of truth for
transcripts. Nothing is copied.

## Security

The server can type into agents that run with bypassed permissions, so it binds to `127.0.0.1`, refuses non-loopback
`Host` and cross-origin `Origin`, and requires `X-Shephrd: 1` on every write.

## License

[MIT](LICENSE). Vendored third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
