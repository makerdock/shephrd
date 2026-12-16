# 0007 — The Supervisor has its own harness; Workspace agents become managers

Amends [0006](0006-supervisor-agent.md). (`0007-prod-watch.md` has the same number; this file keeps the name the run was
given.)

## Context

ADR 0006 made the Supervisor follow the Workspace agents' harness setting and left request handling to the Workspace
agent's playbook. Two things followed: the Supervisor could not run on a stronger model than the cheap one chosen for the
Workspace agents, and a Workspace agent both shaped the user's ask and ran the Sessions.

## Decision

- **Own harness.** The Supervisor reads `<dataDir>/supervisor-harness.json` (`GET`/`PUT /supervisor/harness`, Mac only),
  not the orchestrator setting. Default: the SDK on Claude with `claude-fable-5-2`. eve is not offered. A model the endpoint
  rejects restarts once on the endpoint's default model with a warning on its state; it is never left off. A change applies
  at the next turn. Sessions are filed under driver + model, so one never resumes on another.
- **The Supervisor shapes requests.** It splits a batched message into one ask each, classifies feature or bug, breaks up a
  big feature and writes a self-contained brief naming the fleet and design skills. When it lacks context it sends
  `message_workspace_agent` with `kind: 'plan'`: the Workspace agent starts a **read-only planner Session**; the reply
  returns as a `[report]`, the Supervisor puts the approaches on one `ask_decision` card, and the user's pick leads to a
  `kind: 'build'` instruction. `kind: 'ask'` answers without a Session. `subject` (at most 120 characters) labels each
  instruction. Caps are unchanged; two tasks for one Workspace go as one numbered instruction.
- **Workspace agents are managers.** They run Sessions, handle stuck work, failed checks and approvals. An unshaped request
  still works. New installs and new agents default to the eve driver on SubQ; an existing install is pinned to what it ran
  (`pinExistingInstall`), and an agent with a saved driver keeps it. If eve cannot run (no key, bad base URL) the agent
  starts on Claude and says so. The stored global playbook is migrated once, with a backup; an edited one is left alone
  and raises one card.
- **Typed card replies go to the Supervisor.** A typed reply on a Needs-you card (`Re: <title> (<kind> <id>) — <text>`)
  reaches the Supervisor chat with the card's context and a card-scoped request id (`card-<hash>`). Button picks and
  Dismiss resolve the card as before, then tell the Supervisor in a `[report]`. When the Supervisor is Off, Read-only or
  refuses the turn, the reply goes to the card's own agent. A repeated submit is a duplicate.
- **Reply check.** The Workspace agent records the instruction's subject. Its reply returns as
  `[report] … replied: … (request <id>)` with `Subject: …` and, when the turn also handled other inputs, a user message
  joined it, the turn failed or the reply was empty, a line `⚠ This reply may not answer request <id> (<reason>); do not
  treat it as the answer, ask again.` An instruction that predates subjects is never flagged.
- **Side chat.** The sidebar chat is linked to the Supervisor by default (a saved choice is kept); the Supervisor page
  hides it.
- `server/src/http/guard.ts` is unchanged.

## Consequences

- The Supervisor's model is chosen in Settings → Agents on its own; the Workspace agents can be cheap.
- Replies are conservative: any input alongside an instruction on the SDK or acpx counts as mixed.
- A request that reaches a Workspace agent unshaped (from the user directly) still works, so the split can be rolled back
  without a migration.
