# Plan: make Shephrd faster

Status: plan only (no code changed). Base: `feat/mobile-app-over-same-wi-fi-poc-8ed6` @ `5f7e2e7`, measured 2026-11-23.

**Goal.** Answer "would things be faster if we rebuilt it in Rust?" with measurements, and list the changes that would make Shephrd faster. **Acceptance:** every claim below comes from a read-only measurement on this machine. Each milestone has a numeric pass/fail check.

**Short answer.** No. The biggest slowdown is a bug in our own code: about 27 MB of transcripts re-parsed every 1.5 s, and about 400 KB/s pushed to every viewer. That fix is a few lines of TypeScript. Next come disk hygiene and a real `main` branch through a GitHub remote. Rust would not help with any of these.

---

## 1. Where time and disk actually go

### Measured

| What | Number | How it was measured |
|---|---|---|
| Session spawn: worktree created → first prompt | **5–6 s** (one outlier at 10 s), across all 10 live worktrees | Worktree birth time (`stat -f %B`) vs. the first `user` line in its Claude JSONL |
| First prompt → first agent reply | **1–3 s** | Same transcripts |
| `git worktree add` + `git fetch origin` | Not separable, but part of the 5 s above. With no remote, the fetch fails immediately | `sessions.ts:64`, `:154` |
| First `swift build` in a fresh worktree (cold) | **0–23 s, median ≈16 s** (14 worktrees) | Bash tool_use → tool_result timestamps in every shephrd transcript |
| All `swift build` / `make -C mac` runs | n=167, p50 5.3 s, p90 17.9 s, one 600 s timeout | Same |
| First `npm ci`/`install` in a worktree | **0–12 s** (only 5 of 14 worktrees ever installed) | Same |
| `npm run lint` | n=203, p50 2.1 s, p90 8 s | Same |
| `npm test` | n=117, p50 1.9 s, p90 7.8 s | Same |
| `git merge` (integration) | n=49, p50 1.4 s, p90 2.9 s | Same |
| Server restart commands | n=21, p50 3.5 s, p90 8.7 s | Same |
| `GET /api/state` | **1–12 ms**, 88 KB | 9× `curl` to 127.0.0.1:4848 |
| herdr `session.snapshot` | **3–125 ms**, 75 KB, 23 agents / 46 tabs. 2 timeouts (10 s) in the current server log | 5 direct calls through `herdr/client.ts` |
| **SSE `/api/events`, idle fleet** | **12.3 MB in 30 s (≈410 KB/s per viewer)**: 186 `messages` events + 23 full `state` pushes | `curl -N -m 30` |
| Server process | ~370 MB RSS, **2.7 GB physical footprint** (2.1 GB `MALLOC_LARGE`), 0–16 % CPU sampled | `ps`, `top -l 4`, `vmmap --summary` |

The compute steps (spawn, builds, tests, merges, restarts) all take seconds. None of them is the slow part. What actually costs time is (a) the server hot path below and (b) coordination: integration branches and restarts done by hand (§3).

### Disk

| Where | Size |
|---|---|
| `mac/.build` in 8 checkouts | 200–470 MB each, **≈2.5 GB total** |
| `node_modules` in 3 checkouts (primary, `integrate-all-features`, `mobile-app` which runs the live server) | 749 MB each, **≈2.25 GB** |
| `mobile/build` (`design-refresh` worktree) | 158 MB |
| Shephrd overall (primary + 10 worktrees) | **≈5 GB** |
| Outside the repo: `~/.npm` cache | 4.7 GB |
| Outside the repo: `~/Library/Developer/Xcode/DerivedData` | 3.3 GB |
| Volume | 460 GB, **1.6 GB free** |

Inside `node_modules`, two packages account for almost all of it: `@anthropic-ai/claude-agent-sdk-darwin-arm64` (355 MB, a bundled Claude binary) and `onnxruntime-node` (300 MB, for Laya).

Checking the starting assumption:

- **"Every worktree carries its own ~730 MB `node_modules`"**: partly wrong. 7 of 10 worktrees have none, because agents rarely install. The real disk cost per worktree is `mac/.build`.
- **"Fills the disk"**: Shephrd is about 5 GB of roughly 458 GB used, so it is not what filled the disk. Fixing Shephrd recovers 2–4 GB, which matters at 1.6 GB free. `~/.npm` (4.7 GB) and DerivedData (3.3 GB) are bigger, but the user should clean those; a plan should not do it.
- **"Slows Session startup"**: refuted. Spawn takes 5–6 s and does not run `npm` or `swift`.

## 2. Shared dependencies and build caches across worktrees

### What happens now

- Spawn runs `git worktree add` into `~/.shephrd/worktrees/<ws>/<branch>` and installs nothing (`sessions.ts:137-154`).
- `closeSession` runs `git worktree remove` without `--force`. That removes ignored files too (`node_modules`, `.build`). But it runs only when `unsaved()` is empty, meaning no uncommitted files and no commits that exist only on this branch. Otherwise the worktree is **kept with its build products** (`sessions.ts:247-300`).
- The worktree the live server runs from is `locked`, so it can never be reaped.

### Options

| Option | Disk | Risk | Verdict |
|---|---|---|---|
| **Symlink `node_modules` → primary's** | ~0 | **Broken by npm workspaces.** `node_modules/@shephrd/shared` is a relative symlink to `../../packages/shared`, and it resolves against the *real* path. A worktree's `tsc` would type-check against the **primary's** `packages/shared`, silently ignoring the branch's wire-type changes. Lockfile drift also leaks across branches. | No |
| **Hard links** (`cp -al`) | ~0 | Edits through one link mutate every checkout (an npm postinstall, a patch). | No |
| **APFS clone** (`cp -c -R primary/node_modules`) | ~0 until a file diverges (copy-on-write) | Relative workspace symlinks stay relative and point into the worktree's own `packages/`. Correct only when `package-lock.json` is identical to the primary's. Otherwise fall back to `npm ci --prefer-offline` (≈2–12 s from the warm `~/.npm` cache). | **Recommended** |
| pnpm content-addressed store | Low | Migrating the toolchain, `workspaces` semantics and every doc and script. The win over APFS clones on a single Mac is small. | Not now |
| `npm ci --prefer-offline` everywhere | 749 MB each | Simple and correct, but this is the disk problem we already have. | Fallback only |
| SwiftPM shared `--scratch-path` | Shared | Concurrent `swift build` runs from two worktrees contend on one `build.db` and rebuild each other's outputs on every branch switch. | No |
| SwiftPM `--cache-path` (shared package cache) | Saves ~3 MB | `mac/.build/repositories` is only 3 MB, so this barely helps. | Harmless; skip |
| Seed `mac/.build` by APFS clone from the primary | ~0 initially | `build.db` and module caches hold absolute paths, so SwiftPM will likely rebuild anyway. Cold builds are only ~16 s, so there is little to win. | Experiment only (M1, optional) |
| sccache-style compiler cache | — | No Swift support worth using. The TypeScript side has nothing to compile (raw `.ts`). | No |

### Recommendation

1. **Do not pre-install at spawn.** Most Sessions never need dependencies. Add an opt-in `scripts/worktree-deps.sh` that agents run (documented in `CLAUDE.md`) instead of `npm ci`. It APFS-clones the primary's `node_modules` when `package-lock.json` matches byte for byte, and otherwise runs `npm ci --prefer-offline`.
2. **Accept cold Swift builds** (≈16 s). Reclaim `.build` aggressively instead of sharing it.
3. **Cleanup on close.** When `closeSession` *keeps* a worktree because of unsaved work, it still deletes the regenerable ignored dirs: `node_modules`, `mac/.build`, `mobile/build`, `dist`. Never anything tracked or untracked-but-not-ignored; use `git clean -X` limited to those paths, after a dry-run check. A reopened Session rebuilds in seconds.
4. **Idle reap.** The existing 2-hourly Session health check (`workspace-agent/health.ts`) also drops `mac/.build` in worktrees whose agent has been idle for more than 24 h. Today that would recover ≈2 GB.

## 3. Remote and CI

**What we have now:** no remote. `main` is still the initial commit `e61103f`. There are 26 local branches and 18 merge commits, and work stacks on integration branches (`integrate-all-features` → `mobile-app`). Every new Session is cut from `main` (`baseRef` falls back to the primary's `HEAD`), so each one has to merge the latest integration branch by hand before it sees current code. This Session had to do exactly that. The live server runs out of a feature worktree, which is why that worktree is locked.

**What a private GitHub repo plus Actions gives us:**

- Real PRs. Sessions already open PRs and report them through `report_plan`; `merge_pr` and PR chips would then work end to end.
- `main` moves forward. `baseRef()` already prefers `origin/HEAD` after a `git fetch`, so new Sessions start from current code with **no code change**.
- No more manual integration branches. The live server runs from the primary checkout on `main`, and restarting after a merge becomes routine.
- `unsaved()` gets an upstream to compare against. Closing a merged Session removes its worktree, so the disk cleans itself.
- CI (sketch, one workflow):
  - `ubuntu-latest`: `npm ci`, `npm run lint`, `npm test`. Fast and cheap.
  - `macos-latest`: `swift build` in `mac/`. Optionally `xcodebuild` for `mobile/` (simulator SDK, no signing).

**Costs:**

- Private-repo Actions minutes. macOS runners bill at a multiplier (10× on GitHub's published rates at the time of writing; check before enabling). Keep the macOS job to `mac/**` / `mobile/**` path filters.
- Secrets: none needed. Tests use a temp `SHEPHRD_DATA_DIR`, and nothing calls the API in CI.
- Code leaves the machine (private repo). This is the user's call.

**Decision for the user: which owner.** `gh api user/orgs --jq '.[].login'` lists: `makerdock`, `ui-devtools`, `covidarmy`, `aptopaytech`, `nitrate-trade`, `PROPAGANDAnow`, `tryemerge`, `Capacitr-Inc`, plus the personal account `Utkarshbhimte`. Nothing was created. Before creating the repo, decide whether `main` should first fast-forward to the integration branch the server runs today (`feat/mobile-app-over-same-wi-fi-poc-8ed6`).

## 4. Server hot paths

### H1: Workspace-agent transcripts re-parsed in full every 1.5 s (confirmed, biggest win)

- **Mechanism.** `workspace-agent/routes.ts:78-92` polls each headless Workspace agent's tracker via `getTracker(sessionId, root)`. Every 1.5 s, `fleet.ts:593` drops **every** tracker whose session is not bound to a herdr pane, and headless Workspace agents never are. The next Workspace-agent tick creates a fresh tracker at offset 0, re-reads and re-parses the **whole** JSONL, and returns every message as "changed". `primed` is keyed by session id, not by tracker object, so it still counts as primed and **the full history is broadcast**.
- **Measured.** 10 Workspace agents have a session. Their transcripts include 17.2 MB (shephrd, 472–474 messages), 5.3 MB, 1.8 MB, 1.6 MB and 0.55 MB, so **≈27 MB of JSONL is re-parsed every 1.5 s**. In 20 s of SSE, the shephrd agent alone was re-sent 13 times (3.7 MB). In total that comes to **≈410 KB/s to every viewer**, the iPhone over Wi-Fi included. This is the likely source of the 0–16 % idle CPU and of allocation churn.
- **Fix.** Make tracker lifetime belong to its users. Either the fleet poller drops only trackers it created (pane-bound), or `dropTracker` skips sessions that a live Workspace agent references (pass a `keep` set from `agents.all()`). Also key `primed` by tracker identity, as `fleet.ts` does with its `WeakSet`. Add a regression test: two polls of an unchanged transcript return `[]` and emit nothing.
- **Expected win.** Per tick, ~27 MB parsed becomes ~10 `stat()` calls. SSE at idle goes from ~410 KB/s to under 10 KB/s per viewer. Idle CPU should drop to about 1 %.

### H2: Full `state` pushed on every change

- **Measured.** 23 `state` events in 30 s at 88 KB each (≈65 KB/s per viewer). `publishState()` dedups byte-identical JSON, so the changes are real: activity timestamps, phases, verdicts.
- **Fix.** Send per-Workspace or per-Orchestrator deltas, either keyed replace of changed Orchestrators or RFC 6902 patches. Keep a full `state` on connect and every N minutes as a resync point. This needs a wire-type change in `packages/shared` and Swift mirrors in `mac/` and `mobile/`.
- **Expected win.** 65 KB/s becomes a few KB/s. This matters mainly for the phone. Medium effort.

### H3: Transcript polling vs. `fs.watch`

- Claude transcripts are already incremental: one `stat`, then only the appended bytes (`transcripts/claude.ts:141-180`). Once H1 is fixed, polling costs ~30 `stat()` calls per 1.5 s, which is nothing.
- `fs.watch` (FSEvents) would mostly cut **latency** (up to 1.5 s down to ~50 ms), not CPU. It is worth doing after H1, with the poll kept as a 10 s safety net.
- OpenCode trackers re-query every message and part with **synchronous** `node:sqlite` on every tick (`transcripts/opencode.ts:159-198`). No OpenCode agents are live today (23 of 23 are claude), so this costs nothing now. If OpenCode use grows, gate the query on the session row's `time_updated`.

### H4: `/api/state` rebuilt per request (refuted)

`GET /api/state` returns the in-memory `fleet.state` (`http/routes.ts:48`) in 1–12 ms. The rebuild happens in `refresh()` on herdr events, plus a 5 s safety net. A snapshot takes 3–125 ms, and the build step is bounded by 46 tabs. No change needed. Optional: reduce the 5 s safety net to an event-driven refresh once herdr emits status flips.

### H5: Health check / sweep (refuted as a hot path)

The Session health check runs every 2 h per Workspace (`workspace-agent/health.ts`), and Status checks run every 5 min. Neither is a steady-state cost.

### H6: Memory, not speed: Laya in process

2.1 GB of the 2.7 GB footprint is the Laya ONNX model, loaded in a worker inside the server. It is already native (onnxruntime), so a rewrite would not shrink it. Options, roughly in order of preference:

- unload it after N minutes idle
- run it in a separate process the server can restart
- skip it below a RAM threshold, which `laya.ts` already partly does

Worth a ticket. Not urgent for speed.

## 5. Rust: honest assessment

| Candidate | Would Rust help? | Verdict |
|---|---|---|
| Server request path | `/api/state` is 1–12 ms and I/O-bound | No |
| Transcript tailing | Already incremental. H1 is a lifetime bug, and Rust would have had the same bug | No |
| SSE volume | A protocol problem (full payloads), not a language one | No |
| herdr access | herdr is already the native piece. The snapshot is 3–125 ms | No |
| Laya inference / memory | onnxruntime is already C++. Memory is the model's weights | No |
| Mac and iPhone apps | Already native Swift | No |
| Builds | `swift build` is Apple's toolchain. The TS server has no build step | No |

**Verdict: not now.** No measurement points at the language. A rewrite would cost weeks and give up the shared TypeScript wire types, the Agent SDK and the MCP SDK. Revisit only if, after H1–H2, a profile shows sustained CPU in pure JS work such as parsing or JSON at a fleet size well beyond today's 23 agents. Even then, a narrow N-API helper beats a rewrite.

## 6. Milestones

| # | Milestone | Effort | Acceptance (pass/fail) |
|---|---|---|---|
| **M0** | Fix H1: tracker lifetime and `primed` identity, plus a regression test | 1–2 h | `curl -N -m 30 /api/events` on an idle fleet returns **< 1 MB** (today 12.3 MB). No `messages` event repeats an already-sent message id. Idle server CPU **≤ 2 %** over a 60 s `top` sample. `npm test` and `npm run lint` pass |
| **M1** | Disk hygiene: close-time cleanup of ignored build dirs, 24 h idle `.build` reap in the health check, `scripts/worktree-deps.sh` (APFS clone or `npm ci --prefer-offline`), `CLAUDE.md` note, update `STRUCTURE_SERVER.md` | ½–1 day | Closing a Session with unsaved work leaves its worktree with **no** `node_modules`/`.build`. `worktree-deps.sh` in a fresh worktree takes **< 3 s**, and `df` drops by **< 50 MB**. `npm run lint` passes there and type-checks the worktree's own `packages/shared` (proved with a deliberate type error). Recovers ≥ 2 GB on today's worktrees |
| **M2** | GitHub remote + CI (after the user decides) | ½ day + review | A Session's PR shows lint/test/swift checks. Merging moves `main`. The next Session's worktree starts at the new `main` with no manual merge. The server runs from the primary checkout |
| **M3** | SSE state deltas (H2) + `fs.watch` transcripts (H3) | 1–2 days | Idle SSE **< 10 KB/s**. A new transcript line reaches the app in **< 300 ms** (p90 of 20 trials). Mac and iPhone render the same as before |
| **M4** | Laya memory (H6): idle unload or separate process | 1 day | Server footprint **< 600 MB** when no Status check has run for 10 min. Status checks still return Verdicts |
| — | Rust | — | Not scheduled. Revisit per §5 |

M0 stands alone and should ship first. M1 and M2 are independent of each other. M3 depends on M0. All of this fits in one Session, with M2 gated on the user, so fleet-dispatch is unnecessary.

## Decisions for the user

1. **Remote owner:** which of `Utkarshbhimte` (personal), `Capacitr-Inc`, `makerdock`, `ui-devtools`, `tryemerge`, `aptopaytech`, `nitrate-trade`, `PROPAGANDAnow`, `covidarmy`? Private repo?
2. **Seed `main`:** fast-forward `main` to the branch the server runs today (`feat/mobile-app-over-same-wi-fi-poc-8ed6`) before pushing, or push as-is and land the integration branch as the first PR?
3. **CI scope:** include the macOS `swift build` job (billed macOS minutes), and `mobile/` `xcodebuild` too?
4. **Idle reap threshold** for `mac/.build`: 24 h OK?
5. **Outside Shephrd:** `~/.npm` (4.7 GB) and Xcode DerivedData (3.3 GB) are the biggest reclaimable items on a disk with 1.6 GB free. Clean them yourself (`npm cache verify` / delete DerivedData); this plan touches neither.
