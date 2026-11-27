# Clone-to-Workspace verification

These are off-screen captures of the Mac app's actual `WorkspaceOpenFlow`, taken on 2026-11-27.
No on-screen window or simulator was opened.

- `01-url.png`: HTTPS repository URL and selected parent folder before submission.
- `02-cloning.png`: controls disabled while cloning; automatic agent startup explained.
- `03-opening.png`: refreshing state before selecting the Workspace agent tab.
- `04-workspace.png`: the newly opened Hello-World Workspace, selected agent tab, live working status and automatic kickoff message.

The real clone was `https://github.com/octocat/Hello-World.git`, HEAD
`7fd1a60b01f91b314f59955a4e4d4e80d8edf11d`. `verification.txt` records the returned Workspace and agent session IDs.
The clone has no Git hooks directory (the empty template setting was honored).

The new handler ran on a loopback-only QA bridge on port 4893 with the unchanged HTTP guard. Its open callback forwarded
`{root}` to the running server on 4848, exercising the existing `Fleet.openWorkspace` and herdr `workspace.created`
hook without replacing the live server or starting another server's background agents. The bridge did not call an agent
startup endpoint. The Mac used `SHEPHRD_URL=http://127.0.0.1:4893/api` and the committed
`--render-clone-workspace <output-dir> <repoUrl> <parentDir>` runner.

Checks:

- `npm run lint`: passed.
- `cd mac && swift build -j 1`: passed.
- `cd mac && swift test -j 1 --filter WorkspaceOpenTests`: 4 passed.
- `npm test --prefix .qa`: 15 passed in `server/src/workspaces/open.test.ts`. The temporary npm package's test script was
  `SHEPHRD_DATA_DIR=$(mktemp -d) node --test --disable-warning=ExperimentalWarning '../server/src/workspaces/open.test.ts'`.
  It preserves the normal npm test data-directory isolation while selecting only this target.
- Live HTTP checks: existing clone destination 409; existing root recognized with 409; option injection and mixed
  request forms 400; missing `X-Shephrd` write header 403.

The initial full `npm test` could not load absent dependencies. After linking already-installed dependencies into this
worktree, a full run passed 1,130 tests. Final verification used the focused targets above, with sequential builds/tests.
No dependency or lockfile changes are part of this PR.
