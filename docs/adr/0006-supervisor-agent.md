# 0006 — The Supervisor: one server-level agent above the Workspace agents

## Context

Each Workspace has a Workspace agent (ADR 0005), but nothing sits above them. The user has to open a Workspace to start
work in a new repo or to nudge one Workspace's agent. "Supervisor" used to appear in the docs for the Workspace agent
itself and was on the _Avoid_ list; the hierarchy is now Supervisor → Workspace agent → Project → Worker.

## Decision

- **Name:** Supervisor. It is not the old PA (Fleet HQ's assistant outside herdr, ADR 0002/0003).
- **Starting Workspaces:** it opens or clones **existing** repos only. It never creates a repo.
- **Clone consent:** a repo the user names in chat is cloned without a confirm card. A repo the Supervisor proposes
  itself gets a clone-consent card first.
- **Phone:** full use from the iPhone, with the caps below and exactly **3** phone routes.
- **`server/src/http/guard.ts` is unchanged.** The Supervisor gets no new way past it.
- **Harness:** it follows the orchestrator harness setting, like the Workspace agents.
- **Caps** on Supervisor instructions: 5 per turn, 6 per Workspace per hour, 1 unanswered per Workspace, and 60 turns
  per day.
- **Where it runs:** on the Shephrd server only, not on Instabox.
- **UI:** the Overview shows "Supervisor chat + Standup subtab". A Supervisor instruction reaches a Workspace agent
  marked `[from the Supervisor]`.

## Consequences

- Workspace agents stay in charge of their Workspace; an instruction is advice they may act on, not a command.
- The caps bound a runaway Supervisor; the guard still protects agents that run with bypassed permissions.
- Cloud (Instabox) Sessions cannot be driven by the Supervisor directly; they go through their Workspace agent.
