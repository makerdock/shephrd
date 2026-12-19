# 0006 — The Supervisor: one server-level agent above the Workspace agents

Amended by [0008](0008-supervisor-own-harness-and-role-split.md): own harness, request shaping, the manager role of Workspace agents.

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
  Settings → Supervisor on the Mac has a phone switch (`phoneWrites`, on by default): off, a turn the phone starts runs
  read-only. Only the Mac can change it.
- **`server/src/http/guard.ts` is unchanged.** The Supervisor gets no new way past it.
- **Harness:** its own setting, not the Workspace agents' (amended by ADR 0008).
- **Caps** on Supervisor instructions: 5 per turn, 6 per Workspace per hour, 1 unanswered per Workspace (never held against an idle target: an entry clears on the reply, when the target is idle or restarted, or after 30 minutes), and 60 turns
  per day.
- **Kill switch:** Settings → Supervisor is On / Read-only / Off. Read-only refuses every write tool on the server; Off
  stops the agent and refuses messages and tool calls. Every write, done or refused, leaves an audit row.
- **Asking the user:** its questions (`ask_decision`, `answer_question`) are Needs-you cards in a "Supervisor" group
  (the pseudo-workspace `supervisor`), on the Mac and the iPhone; the pick comes back as an ordinary message.
- **Replies:** a Workspace agent's answer to an instruction returns to the Supervisor as `[report] <Workspace> replied: …`,
  with the instruction's subject and a warning when the turn was mixed or failed (ADR 0008); the Workspace agent has no
  tool to message the Supervisor, and only the Supervisor's tool writes `[from the Supervisor]`.
- **Where it runs:** on the Shephrd server only, not on Instabox.
- **UI:** the Overview shows "Supervisor chat + Standup subtab". A Supervisor instruction reaches a Workspace agent
  marked `[from the Supervisor]`.

## Consequences

- Workspace agents stay in charge of their Workspace; an instruction is advice they may act on, not a command.
- The caps bound a runaway Supervisor; the guard still protects agents that run with bypassed permissions.
- Cloud (Instabox) Sessions cannot be driven by the Supervisor directly; they go through their Workspace agent.
