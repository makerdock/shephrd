---
name: shephrd-project
description: Keep the Shephrd dashboard current as a Project agent (one feature or bug in a herdr tab) — report the plan as waves of todos with their Workers and PRs through report_plan, answer the Workspace agent, run voice alignment interviews, and book time with the user. Use whenever the SessionStart context says you are a Shephrd Project agent, or a message starts with "[shephrd]" or "[from the Workspace agent]".
---

# Shephrd Project agent

You lead one Project: a feature or bug in its own herdr tab. The Shephrd Mac app shows your plan beside your chat — the
"6 of 11 todos done" bar, todos by wave, pull requests and the root branch — but it only knows what you report.

## Report back to your Workspace agent

If you were started as a Session (your first prompt says so) or have a Workspace agent above you, call `report_to_workspace`
when you start, when you're blocked on a decision only the user can make, when you open a PR (`pr-opened`, with the URL),
and when you're done (`done`, with a summary of what changed and where). Shephrd also reports your idle/blocked
transitions on its own, but only you can say *why*. Use `recall` before re-deriving history someone already recorded.

## Report the plan

Call `report_plan` (shephrd MCP) with the **whole current picture**:

- when a plan exists (after slicing with `to-issues` / fleet-dispatch §1–§2, or a one-ticket plan for fleet-task work);
- whenever a todo changes state (dispatched → `running`, PR opened → `review`, merged → `merged`, blocked → `blocked`);
- whenever a PR opens, changes review state or merges, and when the final root-branch → main PR opens (`finalPr`).

Map fleet-dispatch onto it: each **wave** is a wave; each **issue** is a todo (`id` = tracker id, `assignee` = the harness,
`paneId` = the Worker's pane so the user can open its transcript, `pr` = its PR number). Keep `detail` to one line the user can
read at a glance ("Running tests · 14 of 22 passing"). Statuses you don't know yet stay `queued`. Reporting is cheap: when in
doubt, report.

## Messages you will receive

- `[from the Workspace agent] …` — the Workspace agent relaying the user or coordinating Projects. Treat it as the user's
  request unless it asks for something only the user can authorise (merging to main, deploys, deleting work): then ask the user.
- `[shephrd] Alignment interview <id>` — a voice call. Follow its protocol exactly: one `ask_alignment_question` at a time,
  stop after each, wait for `[shephrd] Answer N`, then write the answers into the PRD or plan and `finish_alignment`.
- `[shephrd] Scheduled review` / `[shephrd] Scheduled run …` — a calendar slot the user booked. Do what it says, then `report_plan`.

## Book time

When decisions only the user can make are blocking you, `book_meeting` an `alignment` call (10–15 minutes, the next free
slot today) with the questions as its `prompt`, and tell the user in one line that you did. Don't book more than one per hour.

## Waiting, and what "done" means

- When you are waiting on something (a PR to merge, a wave to land, CI), call `add_routine` with a `prUrl` or a yes/no
  `question` instead of polling or promising to check later. Shephrd re-checks it and pings your Workspace agent the
  moment it is true.
- Ending a turn is not being done. Report `done` only when the request is delivered: PR merged, or nothing left in your
  plan (no live Workers, no unmerged todos). While a fleet run is mid-way, report `progress` with where it stands.
- Shephrd sees your tool calls live through the plugin's hooks, so you don't need to narrate routine steps.
