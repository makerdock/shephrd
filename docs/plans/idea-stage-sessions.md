# Plan: Idea stage rows open the agent that worked on them (Supervisor item M)

**Executor:** one ticket, one Session (`fleet-task`), one PR against `main`. It touches shared types, server and Mac in one commit because the wire types and Swift mirrors must change together. Wave 1 only. Needs user: nothing (no deploy, no secret). NoMac spend (≤ $2/day) for build, tests and screenshots, batched into two runs.

## 1. What the code does today (verified)

- **All six stages run in one planning agent.** `Pipeline.runDoc` (`server/src/ideas/pipeline.ts:~764`) calls `deps.planner(id)` for the idea's single Claude Code pane (the `shephrd_idea=<id>` tab, `agent.ts`). It records `startedAt = now()`, sends the stage prompt, then patches the item with `{status: 'working', paneId, startedAt}`.
  - That covers Research, PRD, User flows, Screens, Landing page and the brand *system* half.
  - **Exceptions run in Codex `shephrd_idea_job` panes** (`startCodexJob`, `pipeline.ts:~1137`): the brand *logos* half (old ideas: all of brand) and the Screens *mockups* (`StoredMockups.paneId`, which never blocks Screens).
- **The server already stores what we need, but does not send it.**
  - `IdeaItem.paneId` is on the wire (`packages/shared/src/ideas.ts`, `home.ts:~205`). It stays after a doc stage completes (`complete()` re-patches `s.paneId`). It follows a restarted planner to the new pane (`tickWorking`). `pickBrand` sets it to null once brand is done.
  - `StoredItem.startedAt` (ms) is **not** on `IdeaItem`.
  - `IdeaItem.files` lists the files that exist (a folder item lists its contents). It does not say which one is *the* output.
- **A prompt is a user message in that pane's transcript**, so `startedAt` ≈ its `ts`. The Mac already has a time-anchored scroll: `ChatFocus {messageId?, at}` in `store.chatFocus[paneId]`, with `ChatFocusStep` (loads older pages, falls back to the nearest message). It is what "Show in chat" uses.
- **Any pane's chat is readable**, live or finished, via `GET /agents/:paneId/content` (a finished pane is served from the persisted copy: 400 messages, 30 days). The idea page's right column hosts `ChatView(paneId: idea.agentPaneId)`.
- **The stage rows** (`IdeaChecklistRow`, `IdeaView.swift:~410`) show a tag (`tagText`, "Waiting on X" for todo), file capsules (`item.files` filtered by `isViewable`), an "Open" capsule (artifact), Re-run, and a preview thumb. Nothing opens an agent.
- Ideas have no Workspace and no Session tab, so "open like a Session from a Workspace" means: show the agent's chat scrolled to the stage's start. There is no `openSession` route.

## 2. Goal and non-goals

**Goal.** From an Idea page, every started stage row opens the agent that did, or is doing, that stage, positioned at where that stage began. A finished stage also links its main output file. A not-started stage says "Not started" and opens nothing.

**Non-goals.** No change to how stages are dispatched (no per-stage Sessions; see §6). No new route. Nothing on the iPhone. `mobile/Sources/IdeaStepsFixtures.swift` is a fixture, so the new fields are optional and nothing is required there. The mobile decoder tolerates unknown keys, which the build confirms.

## 3. Approach

### 3.1 Wire types (`packages/shared/src/ideas.ts`, with the Swift mirror `mac/Sources/Shephrd/Models/Ideas.swift` in the same commit)
Add three optional fields to `IdeaItem`:
- `startedAt?: string | null`: ISO time the stage's current or last run was asked for (from `StoredItem.startedAt`). Re-runs overwrite it, so the row opens the latest run.
- `output?: string | null`: idea-relative path of the stage's main file, if it exists: `research/RESEARCH.md`, `docs/PRD.md`, `docs/FLOWS.md`, `docs/SCREENS.md`, `landing/LANDING.md`, `design/brand/DESIGN.md` (older brand: `design/brand/CHOSEN.md`). It honours IDEA.md path overrides. Null when the file is missing, which is the "deleted file" case.
- `agent?: 'planning' | 'codex' | null`: which kind of pane `paneId` is, so the row can say "Planning agent" or "Codex". A Codex pane has no right-column chat.

`IdeaItem.paneId` stays as is. Swift: `startedAt: Date?` (ISO decoding as for the other ISO fields in the file), `output: String?`, `agent: String?`, all lenient.

### 3.2 Server (`server/src/ideas/home.ts`, `pipeline.ts`, `idea-md.ts`)
- `home.ts` item mapping (`~l.192-212`): emit `startedAt` and `output` (`spec.outputs`/default path, kept only if it exists in `files`) for each item.
- **Keep the pane after a stage ends.** Stop clearing `paneId` where a stage finishes, so a done stage can still open its transcript:
  - `pickBrand` (`pipeline.ts:~729`) currently nulls it. Keep it as `lastPaneId` in the stored item, because `paneId` also means "agent working now" (`needsYou` matching, `tickWorking`).
  - Also write `startedAt` into the stored item for a mockups run, and surface the mockups pane as the Screens item's *Codex* link while it runs.
  - Wire: if a second field is cleaner than overloading `paneId`, use `agentPaneId` per item, but only with a reason found at build time.
- **Pane gone.** After "Restart agent", `tickWorking` rewrites `paneId` only for working items. A done stage keeps the old pane id, whose transcript the content route still serves from the persisted copy for 30 days. The Mac then shows it as an earlier chat (§3.3).
- Stage-start anchor: no new store field. The Mac picks the first *user* message with `ts ≥ startedAt − 5 s`. Open question 1 asks whether to store the message id instead.

### 3.3 Mac (`IdeaView.swift`, `AppStore` ideas/chat bits, `IdeaSnapshot.swift`)
- **Row model (pure, testable): `IdeaStageLink.make(item, idea) -> {tag, openTarget, outputFile}`.**
  - `status == todo` → tag "Not started" (the "Waiting on X" detail moves to the quiet note line), `openTarget = nil`, and the row is not a button.
  - Otherwise `openTarget = .chat(paneId, anchorAt: startedAt, live: paneId == idea.agentPaneId)` when `paneId` is set, else nil (the row says "Its agent has gone" in the help text and is inert).
  - `outputFile = item.output`, shown only when `status == done` (the primary capsule, replacing the "first of `files`" guess); `files` capsules stay for the rest.
- **Affordance.** The whole row title area becomes a plain button (hover wash `Theme.raised`, chevron `›` appears on hover, 0.97 press scale per emil-design-eng, `Motion.standard`; no new colours, aqua "Needs you" block unchanged). A Needs-you row opens the same way; its card buttons keep their own targets. The `agent` tag shows as "Planning agent" or "Codex" in the help tooltip. Keyboard: the row is a focusable `Button`; Space/Return opens.
- **Opening**, `AppStore.openIdeaStage(ideaId, item)`:
  1. `.chat` on the live planning pane → set `store.chatFocus[pane] = ChatFocus(messageId: nil, at: startedAt)`. The right column's `ChatView` already reacts via `onChange(chatFocus)`, so it scrolls in place and the column pulses nothing new.
  2. Codex pane, or an earlier planning pane (restarted agent), → a sheet `IdeaStageChatSheet` hosting `ChatView(paneId:, orchestrator: nil)` read-only (offline note if the pane left), with the same `chatFocus`. It has a title "Research · Planning agent · started 7:08 pm".
  3. Anchor not found (pre-dates the 400-message mirror): `ChatFocusStep.giveUp` toasts "That message is too far back to show", which is what exists now.
- **Done with file**: output capsule "RESEARCH.md" (opens the file viewer, as `open(file)` does today). **Done without file** (user deleted it, or IDEA.md ticks it with no file): no capsule, and the row's note says "RESEARCH.md was removed" (`output == nil` while done and the default path is known), still opening the chat.
- **Running**: `Working` tag + progress as now; the row opens the chat at the stage start and keeps it live. A stage whose agent is stopped on a prompt: opens the same chat, "Needs you" unchanged.
- **Break-ui cases to render in the snapshot harness**: very long idea and stage names (truncate with `lineLimit(2)` and `help`), a missing agent (`paneId == nil` and the pane gone), a deleted output file, an agent still running, an `unknown` stage id from a newer server, and non-ASCII file names. They go on a "Demo data / Worst case" toggle in `--render-idea-steps`.

### 3.4 Docs
`docs/API.md` (ideas section, `~l.814-870`): document `IdeaItem.startedAt/output/agent`, say that a done stage keeps its pane for the transcript, and note there is no new route. `docs/overview/STRUCTURE_MAC.md` (the Ideas line: stage row → chat focus / `IdeaStageChatSheet`) and `STRUCTURE_SERVER.md` (the fields in `home.ts`).

## 4. Verification
- `npm run lint` (typechecks shared, server, plugins).
- Server tests (`pipeline.test.ts`, `ideas.test.ts`): `startedAt`/`output` present on items; `output` null when the file is missing; an overridden IDEA.md path is honoured; a finished brand keeps its pane; the restarted-planner case.
- Swift tests (`IdeasTests.swift`): `IdeaStageLink.make` for the four states, the "waiting" note, an inert row without a pane, anchor selection (first user message at or after `startedAt`), and lenient decoding of an old payload with none of the new fields.
- NoMac, two runs: (1) `swift build` + the ideas tests; (2) `--render-idea-steps` snapshots for **not started, running, done with file, done without file**, plus the worst-case page, before and after (the "before" is a run of `main`, and goes in the same run as the first). Screenshots are embedded in the PR. Report in the PR if either could not run.

## 5. Risks
- `paneId` has two meanings if kept after a stage ends (`needsYou` and `tickWorking` use it for "working now"). Mitigation: read it only on items with `status == working`, plus the separate stored `lastPaneId` for linking. A test covers a done item with a stale pane.
- Time anchoring is approximate: the prompt can land a few seconds after `startedAt`, and a queued prompt can land later when the agent is busy (the run starts a stage "back to back"). Using the first *user* message at or after `startedAt` is right unless two prompts are queued. Accepted.
- A run of stages produces one long transcript; "scrolled to where the stage began" depends on loading older pages (`ChatFocusStep.loadOlder`, ≤ 20 pages). Fine in practice.
- `shephrd_idea_job` Codex panes close when done, so their transcript comes from the persisted/rollout copy, which can be empty. The sheet then shows its existing "nothing recoverable" state.

## 6. Per-stage Sessions: recommendation for the PR text
**Not worth doing now.** One planning agent keeps context between stages (the PRD reads the research it just wrote, the brand system extracts from the landing page it just built), costs one startup and one trust prompt, and gives the user one chat to steer. Per-stage Sessions would isolate transcripts and make "open the stage's Session" literal, and would parallelise independent stages (flows and landing). The price: each re-reads the idea folder from scratch (more tokens, weaker coherence), and there are six startups and six folder-trust prompts. With a stage-start anchor the single chat is navigable, so per-stage Sessions buy little. Revisit if the transcript grows past what the persisted mirror holds, or if stages should run in parallel. The Codex job panes are already per-job Sessions, and this plan links them.

## 7. Open questions (recommendation first)
1. Anchor by time (recommended, no server change in the prompt path), or have the server record the stage prompt's message id? Time is enough; the id needs a transcript read at start.
2. For a finished stage whose pane is gone, open the chat sheet (recommended) or only the file?
3. "Not started" keeps the "Waiting on X" hint as a secondary line (recommended), or drops it?

## Ticket (single)
**T1 — Stage rows open their agent and output.** Touches: `packages/shared/src/ideas.ts`; `server/src/ideas/{home,pipeline,store,idea-md}.ts` and their tests; `mac/Sources/Shephrd/Models/Ideas.swift`; `mac/Sources/Shephrd/Views/Ideas/{IdeaView,IdeaSnapshot}.swift` + new `IdeaStageChatSheet.swift`; AppStore ideas extension; `mac/Tests/ShephrdTests/IdeasTests.swift`; `docs/API.md`, `docs/overview/STRUCTURE_{MAC,SERVER}.md`. Blocked by: nothing. Collides with: nothing open on these files (check `pr_list` before starting). Acceptance: the issue's four points and the screenshots.
