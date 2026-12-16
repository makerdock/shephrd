# T4 PRD: Supervisor request shaping and planner flow

## Problem
Request shaping (classify, split, break up, brief) lives only in the Workspace agent's playbook (`server/src/playbook/default.ts`). The Supervisor, which the user now talks to first, forwards raw text. T5 will slim the Workspace agent into a manager, so the Supervisor must hold these rules first.

## Goal
The Supervisor turns the user's raw thoughts into separate, classified, self-contained tasks, and asks a read-only planner Session for approaches when it lacks context.

## Non-goals
- No playbook change (T5 removes the rules there; for one wave both hold them).
- No reply/subject storage or checking (T8: `reply.ts`, `workspace-agent/agent.ts`).
- No change to `agent.ts` start() (T1) or `http/guard.ts`.

## Behaviour
1. `buildSupervisorPrompt()` gains an **Intake** section: split batched asks; classify each feature or bug; break big multi-part features into tasks; rewrite each brief as goal, context, constraints, acceptance criteria, fitting fleet skill (fleet-planner / fleet-dispatch / fleet-task), plus design skills when UI is involved (platform language skill, emil-design-eng / apple-design, break-ui); the visual-proof rule (feature/bug PRs carry screenshots, recording or GIF; plan, ops, answer work exempt). Existing hard rules unchanged.
2. Planner flow, documented in the prompt: lacks context -> `message_workspace_agent` with `kind: 'plan'` (read-only planner Session, outcome `plan`, the existing `planned` triage path) -> its reply arrives as `[report]` -> `ask_decision` presenting the approaches -> user's pick returns as `Re: ... (approval ask:<id>)` -> `message_workspace_agent` with `kind: 'build'`.
3. `message_workspace_agent` gets optional `kind: 'plan' | 'build' | 'ask'` (default build) and optional `subject` (string, passthrough; T8 owns storage/checks). The instruction text carries the kind (and subject) as a header line so the Workspace agent acts on it without changes to `WorkspaceAgent.instruct`'s signature (T8's file). Audit detail records both.
4. Cap decision: the per-Workspace unanswered cap stays at 1. Raising it would let two batched tasks produce one mixed Workspace-agent turn, which is exactly what T8's reply check has to flag; the default should not widen before T8 lands. The prompt tells the Supervisor to send the tasks of one Workspace as one numbered instruction (the Workspace agent still runs one Session per task) or sequentially after each reply. Users can still raise it in Settings.

## Acceptance
- Prompt tests: intake rules, skills, planner sequence, hard rules still present.
- Tool tests: `kind`/`subject` validated, default build, header in instruction, audit detail; bad kind rejected.
- `npm run lint` and server tests green; STRUCTURE_SERVER.md updated.

## Risks
Both Supervisor and playbook shape requests for one wave: a task may be shaped twice (harmless, the Workspace agent sees an already self-contained brief). `kind` as a text header depends on the model honouring it until T8/T5 give it structure.
