Assignment: #261 (T6) of the Supervisor fleet (parent #257) — fix the blank Supervisor subtab on PR #274. Use the fleet-task skill for #261.
Branch: feat/supervisor-t6-mac-overview-e33b (PR #274; already rebased onto fleet/supervisor-agent at a7a47e2 — fetch it, don't rebase again unless the root moved).
Base branch: fleet/supervisor-agent. Never touch main. Work autonomously; do not ask questions.

## The bug (found by the orchestrator on NoMac, commit 0aad02a)
`swift build` OK, `swift test` 581/0 failures, `--render-overview-tabs <dir>` writes the three PNGs, but:
- overview-supervisor.png and overview-supervisor-empty.png are byte-identical (399780 bytes).
- Both show only the Overview header (Supervisor | Standup), a line "Supervisor · agent idle · 14 / 60 turns today",
  and the Needs-you dock on the right. The chat area below is completely empty: no demo transcript, no
  WorkspaceAgentEmptyChat (BotIcon + "Ask for anything in your Workspaces" + suggestions), no Composer.
- overview-standup.png is correct (today's Overview).
So in the snapshot, the Supervisor subtab never mounts ChatView/Composer for `Supervisor.id`, or mounts it with zero
height, or the demo chat never lands in `transcripts[Supervisor.paneId]` ("agent:supervisor").

## What to check
- OverviewPage.swift's Supervisor branch: is ChatView inside a container that gets no height (e.g. a ScrollView/VStack
  without frame(maxHeight: .infinity), or a GeometryReader in an ImageRenderer/NSHostingView snapshot)? The Workspace
  agent's chat renders in its own snapshots: copy how that one is hosted and sized.
- The chat may only appear once `store.workspaceAgents[Supervisor.id]` / a transcript entry exists: DemoData must seed both
  for the "with chat" render, and the "empty" render must still show the empty state + composer.
- ChatView may key off `store.workspaces.first { $0.id == workspaceId }` and bail out for the pseudo id `supervisor`: grep for
  guards like that in ChatView / Composer / WorkspaceAgentStore and let `Supervisor.id` through.
- In a snapshot, any `.task {}` / `.onAppear` loading won't run before render: the data must be in the store synchronously.

## Done
- Rendered PNGs: overview-supervisor.png shows the demo conversation (a few user/assistant turns, a "from the Supervisor"-style
  tool line is fine) and the composer; overview-supervisor-empty.png shows the empty state + composer; standup unchanged.
  The two Supervisor PNGs must differ.
- You can't build Swift in the box (no toolchain, no NoMac): reason carefully, mirror the existing snapshot code, and say the
  Swift is unbuilt. The orchestrator re-runs build + test + render on NoMac and embeds the PNGs.
- Commit with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, push to the PR branch, then report_to_workspace
  status pr-opened with what you changed and why it was blank.
