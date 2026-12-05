# 0004 — The hierarchy is read from herdr; only plans, meetings and interviews are stored

## Context

Shephrd shows three levels: the Workspace agent (one per repo folder), Projects (one tab per feature or bug) and Workers
(spawned agents). Upper-level agents must be able to message any Project and read any Worker in their scope. The app also needs
each Project's plan (waves, todos, PRs), a calendar of agent meetings, and voice alignment interviews.

## Decision

- **Levels come from herdr, never from a registry.** A Workspace agent is the tab whose Lead pane carries
  `shephrd_level=workspace` (or is labelled `Workspace agent`). A Worker is a pane with a Parent stamp (ADR 0001).
  Everything else is a Project. A restart loses nothing, and a tab that the user makes in herdr by hand is classified
  the same way.
- **Scope is derived per call.** Agent tools name the calling pane (`X-Shephrd-Pane`), and the server derives level
  and reach from the live snapshot. An agent can't widen its scope by claiming a level.
- **One SQLite file for what herdr doesn't hold.** Plans (reported by Project agents through `report_plan`), meetings and
  alignment interviews live in `~/.shephrd/shephrd.db` (`node:sqlite`, no dependency). Transcripts are read from the
  harnesses' own stores and never copied.
- **Agents drive interviews; Shephrd relays.** The agent asks through a tool, the app speaks and records, and the answer
  goes back as a prompt. Shephrd never writes questions itself.

## Consequences

- A Project's plan is only as current as its agent's last `report_plan`. The `shephrd-project` skill tells agents when to
  report, and a scheduled `review` meeting asks for a fresh one.
- A tab label of `Workspace agent` is enough to promote a tab. That is deliberate (it can be fixed by hand in herdr), and
  only the first such tab in a Workspace counts.
