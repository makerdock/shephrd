# Orchestration speed: starting a Session

What was done to make a new Session reach its agent's first token sooner, and why a warm pool of boxes was not built.

## Built

- **Enrichment runs beside the spawn.** It starts first, before triage; fetch, worktree and tab (local) or box create and
  setup (cloud) go on meanwhile. Only writing the brief and launching the agent wait for it. A spawn that fails aborts it.
- **The box setup has two halves** (`prework.ts`): `prepareScript` (tools, fetch, branch, plugin, skills, settings) and
  `launchScript` (brief, Claude Code). `CloudBoxes.start` uses both when the brief is still being written, which costs one
  more exec (~1.55 s), and the single `preworkScript` when it is already there.
- **`npm ci` runs in the background in the box.** A lock the kernel frees when the installer dies, a status file, and a
  `PreToolUse` hook on Bash keep the agent's commands off a half-installed tree; a failed install is told to it once, and one
  still going after 500 s is stopped and counts as failed, so a hung install never keeps the agent out of its shell.
  `SHEPHRD_CLOUD_DEPS=foreground` on the server puts it back in front of the agent.
- **Creates overlap.** The cap check is still one at a time and counts the creates under way; the creates are not serial.
- **One `[spawn]` log line per start** with each stage's time, the box's own stages included.

## Numbers

Virtual clock (`cloud/spawn-critical-path.test.ts`), seconds until Claude Code is launched. Measured in production: enrich
20, create 8, exec 1.55. Measured on the server, not in a box: `npm ci` 14. Assumed: git 3, plugin 5, skills 2.

| Simulated case | Before | After |
|---|---|---|
| Cloud start, enrichment on | 53.55 | 21.55 |
| The same without `npm ci` (no lock file) | 39.55 | 21.55 |

Both columns leave out what comes before the box: intake triage (a model call, 8 s at most) and, before, the server's fetch.
The box waits for triage, so in the new order a triage over 2.45 s adds to the total: 24.1 s with 5 s, 27.1 s with 8 s. The
setup's stages are also modelled without `npm ci` competing for the box's 2 vCPUs.

Enrichment is now the critical path: 20 of the 21.55 s. The next gain is a faster or smaller pass, or starting the agent
without it and delivering the addendum as a follow-up message.

## A warm pool of boxes: feasible, not built

**Gain.** Today little: create + setup (about 17.5 s) already hide behind enrichment (about 20 s). It pays only with
enrichment off or much faster, where a start could drop from about 17.5 s to a resume (~1 s) plus one exec.

**What is bound at create**, and whether a generic box could take it later:

| Bound at create | Can it wait? |
|---|---|
| Env (`SHEPHRD_SESSION`, `_WORKSPACE`, `_BRANCH`, `_REPO`, `_ROLE`, `_PARENT_PANE`) | Yes. Nothing in the box reads these today; the launch exec could write them to `box-env.sh`. |
| Secret names (Claude, GitHub, NoMac) | Mostly. Claude and GitHub are the same for every box. NoMac's depends on the day's cap, so a pooled box may hold a key a new box would be refused. |
| Labels (`shephrd_session`, `shephrd_request`, `shephrd_workspace`, role) and the name | **The blocker.** Ownership, the caps, the reaper and the conflict check all read them from the provider's list. |
| `--delete-after` (24 h at most, fixed at create) | No. A pooled box has less life left for its Session; the pool must be replaced at least daily. |

**Blocker.** Our provider interface has no call to change a box's labels or name, and we have not checked whether
Instabox's `PATCH /v1/machines/{id}` can. If it can't, a claim needs a local record (box → Session) that every reader of
the labels consults, which is a correctness risk: a lost record makes a live Session's box look like an orphan.

**Design, if it is wanted.** Per repo, keep N boxes labelled `shephrd_pool=<repo>` with `prepareScript` run up to the
branch step, then paused. To claim one, under the cap gate: relabel, resume, fetch, create the branch, launch. If any step
fails, delete it and create a box the normal way. The reaper leaves pool boxes alone up to an age (~12 h), then replaces them.

**Cost.** A running 2 vCPU / 4 GiB box is $0.017/h: $0.41 a day, $12 a month each. Paused it costs disk only, inside the
plan's 200 GiB. Each one also takes one of the `SHEPHRD_CLOUD_MAX` slots (4 by default), so the cap would have to count
the pool separately.
