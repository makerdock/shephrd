# Workspace migration: two-server proof (#227)

What moving a project between two real Shephrd server processes does, recorded on 2026-12-02 in a throwaway Instabox box.
The Mac screens of the feature are in `../machine-move/` (#226); nothing user-visible changed here, so no new renders.

- `1-two-server-move.png`: terminal capture of `scripts/migration-e2e.ts`, one whole move. A source project with an
  unpushed branch, a modified, staged and untracked file, two stashes, a Session worktree with a draft, ignored
  `node_modules` / `dist` / `.env`, a 5 MB and a 9 MB upload, a token in a record, an upload, `origin`, a credential helper
  and a hook, moved by a relay that talks HTTP to both servers the way the Mac does. 41 checks, each under its fault-matrix
  row.
- `verification.txt`: the commands run, that output in full, every machine-move test (70 passed, the fault matrix among
  them), the data-loss fix shown failing without it, lint, the full server suite and why its 5 failures are not this
  change's, and the ports used.

How it runs (`server/scripts/migration-fixture.ts`): each server is a child process with its own data folder and fake
home, on a loopback port the OS chose, serving the real migration routes behind the real localhost guard, JSON parser and
response redaction. Its environment is an allowlist (no `GH_TOKEN`, `SSH_AUTH_SOCK` or `GIT_*` of the parent). GitHub is
local bare repositories: `url.<path>.insteadOf` in the source's fake home, and an `ssh` stub serving them on the
destination. `gh` is a stub that fails. A test's state (free space, the GitHub login, busy agents, a slow clone) is a file
in the child's data folder, so it survives a SIGKILL and a restart.

Run it again (from `server/`, on Linux or macOS, not while the Mac is overloaded):

```
node --disable-warning=ExperimentalWarning scripts/migration-e2e.ts [record.txt]
SHEPHRD_DATA_DIR=$(mktemp -d) node --test --disable-warning=ExperimentalWarning 'src/machine-move/*.test.ts'
```
