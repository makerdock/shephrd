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
a Session worktree or from the primary checkout. To redeploy the latest `main`:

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

## Database

There's exactly one: SQLite at `~/.shephrd/shephrd.db`, through Node's built-in `node:sqlite`, with no server and no
dependency. It holds only what nothing else holds: reported Project plans, calendar meetings, alignment interviews, and
Group chat posts. herdr remains the source of truth for agents and tabs, and the harnesses remain the source of truth for
transcripts. Nothing is copied.

## Security

The server can type into agents that run with bypassed permissions, so it binds to `127.0.0.1`, refuses non-loopback
`Host` and cross-origin `Origin`, and requires `X-Shephrd: 1` on every write.
