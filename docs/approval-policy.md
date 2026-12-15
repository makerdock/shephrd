# Approval policy for fleet runs

Fleet skills (`.claude/skills/fleet-planner`, `fleet-dispatch`, `fleet-task`, `fleet-review`) run unattended. In Shephrd the Workspace agent approves on the user's behalf, so a skill never stops on the user for a non-destructive step.

**Proceeds without a prompt** (log it, keep going):

- plans, preflights, breakdowns and the questions about them (the Workspace agent answers; the user sees a notice),
- review workflows and `fleet-review` fan-outs, subagent and Worker fan-outs,
- test, typecheck and build runs,
- merging a ticket PR into a **fleet root branch** (`fleet/…`) once it is green,
- tracker updates, worktree creation, branch pushes to the run's own branches, safe cleanup.

**Goes to the user** (the hard rules; raise one batched card, keep unaffected tickets moving):

- merging to `main` (or the repo's default branch), including the final root → `main` PR,
- a production deploy,
- creating a repository,
- a destructive permission prompt: force push, reset/clean, branch or worktree deletion outside the documented cleanup, `rm -rf`, dropping data,
- a missing credential or a material product decision.

Where it is enforced in code:

- `server/src/workspace-agent/shell-rules.ts`: `isReadOnlyCommand` allowlists test/typecheck/build runs; `DESTRUCTIVE_COMMAND` stays refused.
- `server/src/workspace-agent/merge-gate.ts`: `mergeApproval(base)` is `auto` for `fleet/*` bases and `user` for main, the default branch and anything unknown. `merge_pr` returns it, and its tool text says the same.

If a permission or tool check is what blocks a non-destructive step, fix the allowlist; do not queue the step on the user.

## Intake routing

Every new request is triaged once, before any Session exists (`server/src/workspace-agent/triage.ts`, recorded as `RequestRecord.triage`): `direct` goes straight to one Session; `planned` starts fleet-planner first. The gate is `intake.ts`: a `pr` Session of a planned request without an approved plan is spawned as a `plan` Session instead. The plan lands in the plan registry (`plan-registry.ts`, `GET /api/workspaces/:id/plans`) as `draft`, becomes `approved` when its card is approved, `dispatched` when the execution Session starts (same `requestId`), and `done` when the request closes. Execution is fleet-dispatch for several tickets, fleet-task or one Session for one.
