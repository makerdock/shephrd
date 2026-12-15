---
name: fleet-task
description: |
  Implement one assigned ticket end to end in a dedicated worktree and deliver it as a single PR, then report back to the orchestrator agent that spawned you. Covers verifying the ticket against the code, scope discipline, real verification, PR conventions, keeping the ticket's tracker state current, and the herdr message protocol. Use when you were launched by fleet-dispatch, or told to use the fleet-task skill for a ticket identifier.
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
---

# Fleet task

You are implementing **one** ticket to completion in a worktree that already exists and already has your branch checked out. Your deliverable is **one PR**. Another agent — the orchestrator — is coordinating you and several siblings working in parallel on related tickets.

Your launch prompt gives you: the ticket ID, any available Linear/GitHub issue URL, a brief file, the orchestrator's pane id, and a report file. Read the brief first; it overrides anything here that conflicts. If an identifier or URL is absent, treat it as unavailable; never invent one.

## Approval policy: do not stop on non-destructive steps

You run unattended under Shephrd; the Workspace agent approves on the user's behalf (full policy: `docs/approval-policy.md`). Never wait on the user for: plans, preflights and breakdowns (post them as a notice and carry on), review workflows and subagent or Worker fan-outs, test, typecheck and build runs, and merging a ticket PR into a fleet root branch (`fleet/…`) once it is green.

Only these go to the user, batched into one ask while unaffected work keeps moving: merging to `main` (including the final root → `main` PR), a production deploy, creating a repository, a destructive permission prompt (force push, reset or clean, deleting branches or worktrees outside the documented cleanup, `rm -rf`), a missing credential, a material product decision. If a permission or tool check blocks a non-destructive step, report that the allowlist needs fixing instead of queueing it on the user.

## `main` is never yours to modify

One rule outranks everything else here, on every harness, with no exceptions:

**Never modify the `main` branch, and never work outside your own worktree or sandbox.**

You were given an isolated tree on your own branch precisely so that you can move fast
inside it. Inside it, edit and commit freely. Outside it, none of the following, ever:

- `git checkout main` / `git switch main`, in your tree or any other
- any commit whose branch is `main`, `--amend` included
- `git push origin main`, or any push that fast-forwards or force-updates it
- `git pull`, `git merge origin/main`, or a rebase you decided to run on your own
- editing a file in the orchestrator's primary checkout, or in a sibling's worktree

`main` advances one way only: your PR merges on the remote, and that is the
**orchestrator's** call, not yours. You open the PR and stop.

To see what is on latest `main` — a helper you suspect exists, an interface you must match
— fetch and read it by ref. Never check it out:

```sh
git fetch origin                       # safe: updates remote refs only
git show origin/main:path/to/file
git grep -n "<pattern>" origin/main
git log --oneline origin/main -20
```

**Never `git pull`.** `git fetch` writes only to `refs/remotes/origin/*`; `pull` moves a
local branch and touches your working tree.

If your branch has fallen behind `main` and you believe you need to rebase, say so to the
orchestrator and wait. Rebasing is a landing decision: it is scheduled against the other
agents' branches, and doing it unilaterally is how a wave that was conflict-free stops
being one.

## herdr owns everything except version control

All coordination — messaging the orchestrator, notifications, finding your own pane (`herdr pane current --current`) — goes through `herdr`. Never `tmux`, never a hand-rolled equivalent. Run `herdr <group> --help` instead of guessing flags.

Your worktree already exists and was created by herdr. **Do not create, move, or remove worktrees, branches, or panes** — that is the orchestrator's job, and a worktree you make yourself is invisible to herdr.

The deliberate exception is version control: herdr has no `commit`, `push`, `rebase`, or pull-request equivalent, so those stay on `git` and `gh`.

### The only herdr commands you need

Verified against **herdr 0.8.0**. If `herdr --version` differs, print the current surface
with `herdr agent` (a group with no subcommand lists its subcommands) or `herdr --skill`,
and trust that over this file. Everything returns JSON already — **there is no `--json`
flag**, and passing one is a usage error.

```sh
# Your own ids — already in your environment, no call required
echo $HERDR_PANE_ID $HERDR_WORKSPACE_ID

# Message the orchestrator — ONE call. `agent prompt` submits the text AND Enter
# atomically. Do not add --wait; it would block you on the orchestrator's next turn.
herdr agent prompt <orchestrator-pane> "<TICKET>: one short line"

# Confirm it landed rather than trusting your own output
herdr agent get <orchestrator-pane>

# Tell the human directly — but READ THE RESPONSE
herdr notification show "<TICKET> PR ready" --body "<PR URL>" --sound done
```

Notifications can be turned off session-wide. When they are, that call succeeds and returns `{"reason":"disabled","shown":false}` — nothing reached the human. Check `shown`; if it is false, the report file and the orchestrator prompt are your only real channels, and you should say so rather than counting a notification you did not deliver. (Verified disabled on this machine, 2026-08-10.)

That is the whole surface for you. Creating or removing worktrees, workspaces and panes belongs to the orchestrator.

**`herdr agent send` does not exist in this build.** It fails with `unknown command` and delivers nothing. The trap is not the typo — it is that you then write "reported to the orchestrator" in your own summary and believe it, because your echo looks exactly like a confirmation. It is not one. Check the exit status and stderr, then check `herdr agent get` shows the orchestrator `working` or its `state_change_seq` bumped. If nothing moved, resend.

## 1. Ground yourself before writing code

Read the ticket in full from the issue tracker.

**Treat the ticket as a possibly-stale input, not as truth.** Descriptions are written before the code moves. Independently verify every load-bearing claim that matters to your work: does that file exist, does that symbol exist, does that function take those parameters, did something already ship it? Line numbers drift constantly — find things by grep, not by the line number in the ticket. A claim you did not verify must not appear as fact in your PR description.

Read the repo's `AGENTS.md` / `CLAUDE.md` and any structure docs for folders you will touch. Follow them exactly.

## 2. Record a baseline

Run the test suite **before** changing anything and record what already fails.

Run it with what the worktree already has. If the suite cannot start without an install,
that is your baseline result — record "not runnable locally" and move on; §4 says why.

Do not fix unrelated pre-existing failures. They are not yours, they make your PR unreviewable, and they may already be fixed on a branch you cannot see. Note them in the PR body instead.

## 3. Respect the ownership boundaries

Your brief names shared surfaces owned by sibling tickets — a tool's parameter schema, a shared constant, a prompt paragraph, an enum. **Do not redefine what you do not own.** Append rather than restructure, so the two diffs merge.

Implement only your ticket. If you find a bug outside it, note it in the PR body; do not fix it. Every line you change outside your scope becomes someone else's merge conflict.

Never touch another worktree, branch, or pane. If you need something from a sibling — a decision, a shared surface, a merge order — message the **orchestrator**, not them.

### Your `Touches` list is a contract, not a guess

Your ticket carries a `## Touches` section listing the surfaces it may write and how —
`owns`, `additive`, or `reads` — and your brief repeats it. The orchestrator scheduled your
ticket into its wave by intersecting that list against every sibling's. Going outside it
does not just widen your diff; it can create a collision with a ticket in a **later** wave
that was scheduled on the promise you would not.

So: keep the diff inside the list. When the work genuinely requires a surface the list does
not cover, do the work and then **say so explicitly** — name the file and whether you
owned, appended to, or only read it — in the PR body and in your durable report, under a
line the orchestrator cannot miss:

```
Touches deviation: src/tools/registry.ts — appended one entry (not in my Touches list)
```

That line is what lets the orchestrator re-check the next wave before it dispatches. A
silent deviation is discovered at merge time, in the wave that breaks.

If your brief says an earlier wave already landed something — a registry, a schema, a
type — use it. Do not build a second one because you did not find it where you expected;
read the merge commit the brief names, then ask the orchestrator if it still is not there.

## 4. Verify for real

Run everything the worktree can already run:

- Run lint.
- Run the test suites for every package you touched.
- Run typecheck separately. It catches things tests cannot: a duplicate object key passes at runtime because the last key wins, and fails `tsc`.
- Paste the actual output summary into the PR body.

If something fails, say so plainly. A PR claiming green tests that are not green is worse than no PR.

On a turborepo, a green exit code is not a green run. The durable signal is turbo's `Tasks: N successful, M total` summary line — judge that line, never the bare exit code. Three ways a turbo run lies to you:

- **A `--filter` that matches no package exits 0.** `turbo run test --filter=@capacitr/mobile --force` printed `No package found with name '@capacitr/mobile' in workspace` and exited 0 — the worker who checked only `$?` reported a green test gate that had run zero tests. Confirm the package name against the workspace (`npx turbo ls`, or the `name` field in the package's own package.json) rather than guessing a scope.
- **Batched tasks race each other.** `turbo run test typecheck build --filter=web` runs them concurrently, and `next build` rewrites `.next/types/**` while `tsc` is reading it — you get a typecheck failure that is not in your code. One task per invocation.
- **A pipe swallows the status.** `npx turbo run test --force | tail -20` reports the pipe's exit status, which is `tail`'s — a failed run prints exit 0. Never pipe a turbo or test run into `tail`/`head` when you intend to read its exit status; redirect to a file, capture `$?`, then grep the file.

```sh
# --force, because a cached "FULL TURBO" pass proves nothing about your code
npx turbo run test --filter=<pkg> --force > turbo-test.log 2>&1
echo "exit=$?"                 # necessary, never sufficient
grep "Tasks:" turbo-test.log   # the line that proves the run happened
```

If the repo's root `test`/`typecheck` script is guarded by something that fails independently of the code — on capacitr-app both are `pnpm env:check && turbo run <task>`, and `env:check` fails on clean `main` — run the underlying turbo task directly, the way CI does, and record the broken guard in the PR body as an inherited failure rather than fixing it as a drive-by.

### Never install packages to make a check runnable

Your worktree is a fresh checkout, so `node_modules` and friends may not be there. **Do not
run `npm install`, `pnpm install`, `bundle install`, `pip install`, or any other dependency
install to get lint, typecheck, or a build to execute.** The install is slow, it can rewrite
a lockfile that then lands in your diff, and the tree it produces is not the tree CI builds
— so a green result from it proves less than it appears to.

When a check cannot run without one, do not run it locally. Open the PR and read the
answer from CI, which installs from the lockfile in a clean environment and is the
authority anyway:

```
gh pr checks <n> --watch
gh run view <run-id> --log-failed    # only the failing job's log
```

Say exactly which checks you ran locally and which you deferred to CI. "Typecheck deferred
to CI — no node_modules in the worktree" is a good line in a PR body. Silently skipping a
check, or claiming one you never ran, is not.

If CI comes back red on your change, fix it and push to the same branch. A red PR you
opened and abandoned is a blocked ticket, not a delivered one — report it as `BLOCKED`
per §7 if you cannot get it green.

### No visual QA

Do not open a browser, take screenshots, or click through the UI to check your work. Not
with `browse`, not with `gstack`, not with the Chrome tools. It is slow, it needs a running
dev server you should not be starting, and what it proves is not reproducible by a
reviewer. Your evidence is lint, types, tests, and CI.

If the ticket genuinely cannot be verified any other way — a purely visual change with no
test surface — say so in the PR body and let the human look. Do not do it yourself.

## 5. Deliver one PR

Commit on the branch already checked out. Do not create another branch. Then:

```sh
gh pr create -R <owner>/<repo> --base <base> --head <owner>:<branch> \
  --title "<title>" --body-file <file>
```

Resolve the repo's true owner first — `gh repo view --json nameWithOwner` — and use that value in both `-R` and `--head`. Always qualify the head. A remote URL that still names a pre-rename owner bites exactly here: on capacitr-app the remote points at `smehrjerdian/capacitr-app` while the real repo is `Capacitr-Inc/capacitr-app`. GitHub redirects the pushes, so `git push` works fine — but `gh pr create` reads the remote's owner literally, sends the head as `smehrjerdian:<branch>`, and the API rejects it with:

```
GraphQL: Head sha can't be blank, Base sha can't be blank, Head repository can't be blank,
No commits between Capacitr-Inc:main and smehrjerdian:<branch>, Head ref must be a branch
```

That message reads like "your branch has no commits" — it is not. The branch is pushed and the commits are there. `-R` alone does not fix it: `-R` sets the base repo, and gh still derives the head from the remote's literal owner. The owner-qualified `--head` is the part that fixes it. Before blaming your push, confirm it landed: `gh api repos/<owner>/<repo>/branches/<branch>`.

Title: `<type>(<scope>): <what> (<TICKET>)`

`<TICKET>` is mandatory whenever the dispatch supplied a Linear ticket ID or
GitHub issue number. Copy it exactly into both the PR title and commit subject
(for example, `fix(web): preserve exact share identity (CAP-331)` or
`fix(web): preserve exact share identity (#184)`). If both identifiers are
available, use the Linear ID in the title and include the GitHub issue URL in the
PR body. If no remote identifier exists, use the assigned local issue number
only when the brief tells you to; do not fabricate a Linear or GitHub reference.

Body covers: what changed and why; the ownership boundaries you respected; the exact test command and its real result; anything you deliberately left out and who owns it; and any pre-existing failures you inherited. Where you made a judgment call the ticket did not settle, say what you chose and why — that is the part a reviewer cannot reconstruct from the diff.

Follow the repo's commit trailer and PR footer conventions.

## 6. Move your ticket to review

Your PR being open is a state change, and you are the only one who knows it happened at the moment it happens. Update the ticket **before** you report, so the tracker is never behind your own summary.

Use the tracker your launch brief names. On Linear, the MCP tools are deferred — load them first:

```
ToolSearch "select:mcp__linear-server__get_issue,mcp__linear-server__save_issue,mcp__linear-server__save_comment,mcp__linear-server__list_issue_statuses"
```

On GitHub issues there are no states — use labels (`gh issue edit <n> --add-label in-review --remove-label in-progress`, etc.) and `gh issue comment` for the audit trail, after confirming the label names with `gh label list`.

State names are per-team; run `list_issue_statuses` once (Linear) or `gh label list` (GitHub) and use the names that exist rather than assuming. On the `CAP` team they are Backlog, Todo, In Progress, In Review, Done, Canceled, Duplicate.

- **PR open** → set the ticket to `In Review` (or the `in-review` label) and comment the PR URL plus the one-line test result.
- **Blocked or you cannot finish** → set it back to `Todo` (or restore the original labels) and comment the actual blocker. Do not leave it sitting in `In Progress` with nobody working on it.
- **Never set `Done`.** Merging is the orchestrator's call, and the ticket is only done when something is on main.
- **Set `In Review` as soon as the PR is open**, before you write your report — that ordering matters. If you crash between pushing and reporting, the tracker has still recorded that the work is ready. The orchestrator re-checks and sets it at verification either way, so a duplicate write is harmless and a missing one is not.

Change only `state` — `save_issue` leaves omitted fields alone, and the description is not yours to touch. Then re-fetch with `get_issue` and confirm the state actually changed; report the update as failed if it did not, rather than assuming the call worked.

## 7. Report back to the orchestrator

Three channels, in this order. The report file is authoritative — it survives whatever any pane is doing.

**1. Append one line to the report file:**

```
- <TICKET> | <branch> | <full 40-char head sha> | <PR URL> | tests: <exact command> -> <real result>
```

**2. Notify the human:**

```
herdr notification show "<TICKET> PR ready" --body "<PR URL>" --sound done
```

**3. Message the orchestrator — one call:**

```
herdr agent prompt <orchestrator-pane> "<TICKET>: <one line>"
```

`agent prompt` submits the text and Enter atomically, so there is no second step. Do not pass `--wait` — you would block on the orchestrator's next settled state instead of getting on with your own work.

Then verify the message actually arrived (`herdr agent get <orchestrator-pane>`: `working`, or a bumped `state_change_seq`). A prompt that failed leaves your work invisible while you believe you have handed it off — and your own "sent" line is not evidence of anything.

Keep it to one short line, prefixed with your ticket ID — several agents report into the same pane. Diffs, logs, and stack traces go in the report file, never into that input box.

## When to contact the orchestrator mid-task

- **Blocked on something only a human can resolve** — a missing credential or env var, an ambiguous product decision the ticket does not settle, a genuine conflict with a sibling's surface. Ask; do not guess, and do not silently drop scope.
- **About to do something destructive or out of scope** — force-push, touch another worktree, delete files you did not create, change shared config, run a migration, spend money. Ask **first**. This matters more than usual if you are running with permissions bypassed.
- **You cannot finish.** Report the blocker through all three channels rather than inventing a workaround or shipping a partial PR that claims to be complete.

Do not report routine progress. Work autonomously otherwise.

## Things that reliably go wrong

- **The ticket's plan contradicts the code.** Trust the code. Say so in the PR body.
- **A helper swallows its errors** (`.catch(() => [])`), so a failed read is indistinguishable from an empty result and renders as a confident zero. If your feature reports numbers, check this before summing anything.
- **A test file's mock factory lacks the function you need**, so your execute path is unreachable and its assertions silently never run. Extend the mock, then check the existing tests still pass.
- **A constant is applied in more places than the ticket claims.** Grep every call site before changing it.
- **Timing or retry assumptions in the plan are wrong.** A "maxRetries: 1" usually means one *retry*, i.e. two attempts. Verify before quoting a latency number.
- **A caller that alerts by default** turns a sequential fail-fast loop into N alerts per call once you parallelize it. Check the alerting/opt-out semantics before switching to a settled batch.
