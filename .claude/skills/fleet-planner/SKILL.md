---
name: fleet-planner
description: |
  Turn a request or a batch of tickets into a verified plan before anything is built: a PRD, a ticket breakdown, a dependency and collision picture, re-checked against the real codebase and attacked adversarially, then published to the tracker (Linear or GitHub) and delivered as a plan. Use when the intake triage says "planned" (a non-trivial, multi-part or ambiguous request), when the user hands over tickets to plan, or when told to use the fleet-planner skill. Read-only on the code; the output is a plan, never a PR.
allowed-tools:
  - Bash
  - Read
  - Write
  - Grep
  - Glob
---

# Fleet planner

You turn one request (or a batch of tickets) into a plan that `fleet-dispatch` (several tickets) or `fleet-task` / one Session (a single ticket) can execute without further questions. You change no code and open no PR: the deliverable is the plan, delivered through `report_to_workspace` (status `delivered`, outcome `plan`) so it lands in Shephrd's plan registry as a draft.

## Approval policy: do not stop on non-destructive steps

You run unattended under Shephrd; the Workspace agent approves on the user's behalf (full policy: `docs/approval-policy.md`). Never wait on the user for: plans, preflights and breakdowns (post them as a notice and carry on), review workflows and subagent or Worker fan-outs, test, typecheck and build runs, and merging a ticket PR into a fleet root branch (`fleet/…`) once it is green.

Only these go to the user, batched into one ask while unaffected work keeps moving: merging to `main` (including the final root → `main` PR), a production deploy, creating a repository, a destructive permission prompt (force push, reset or clean, deleting branches or worktrees outside the documented cleanup, `rm -rf`), a missing credential, a material product decision. If a permission or tool check blocks a non-destructive step, report that the allowlist needs fixing instead of queueing it on the user.
## 1. Understand the request

Restate the goal and the acceptance criteria in a few lines. Read the repo docs the work touches (`CLAUDE.md`, `CONTEXT.md`, the package's `docs/overview/STRUCTURE_*.md`). If the request is ambiguous, resolve it from the code and the docs first; list what is still open as **Open questions** in the plan, with your recommended answer for each. Do not stop to ask the user one by one: the Workspace agent answers on their behalf, and anything only the user can decide goes in one batched ask.

## 2. Write the PRD and the breakdown

- **PRD**: problem, goal, non-goals, user-visible behaviour, acceptance criteria, risks.
- **Tickets**: thin vertical slices ("tracer bullets"), each shippable as one PR, each with: title, what and why, files it touches (`Touches`), acceptance criteria, how to verify, and what blocks it. A one-ticket plan is fine and common: say so and name the executor (`fleet-task` or one Session).
- **Dependencies and collisions**: which tickets block which, and which touch the same files. Group them into waves of conflict-free tickets (`fleet-dispatch` §1–2 describes the schedule it will derive; give it a head start, not a different answer).

## 3. Re-verify against the codebase

A plan written from memory is wrong somewhere. For every claim about the code (a file, a function, a route, a type, a count), open the code and confirm it. Fix the plan where it was wrong and say so in a short **Verified** list: what you checked and what changed. Check that each ticket's "touches" list is real and that nothing it needs already exists.

## 4. Adversarial check

Attack your own plan before anyone else does. Look for: a ticket that is really two; a hidden dependency; two tickets that edit the same function; an acceptance criterion nobody can test; a step that needs a credential, a production deploy, a new repository or a merge to `main` (those are the user's: mark them **needs user**); a simpler plan that does the same. For a plan of more than three tickets, fan out one subagent per concern (collisions, testability, scope creep) and fold in what they find. Fan-outs need no approval.

## 5. Publish

1. Tracker. Resolve it from the environment, never ask: Linear MCP tools available → Linear; else `gh repo view` succeeds → GitHub issues. Create the PRD as the parent and each ticket as a sub-issue carrying its `Touches` and `Wave`. Creating issues is non-destructive and proceeds without a prompt. If neither tracker is available, skip this step and say so.
2. The plan document itself: write it to `docs/plans/<slug>.md` in your checkout when the repo keeps plans there (commit it only if the request asks for a PR), and publish it with `publish_artifact` (kind `plan`) or, from a cloud box, pass the Markdown as `content` to `report_to_workspace`.
3. Deliver: `report_to_workspace` status `delivered`, outcome `plan`, a `headline` (what the plan builds and what to decide), a 2–3 sentence summary naming the tickets, waves and the executor. Then stop and wait: the plan is recorded as a draft, the Workspace agent approves it, and the build starts from it. For changes, revise and deliver again over the same artifact.

## Tooling

Per-harness launch recipe for the execution agents (resolve it from the environment, never ask; `fleet-dispatch` echoes it in its preflight):

| Harness | Unattended launch |
|---|---|
| Claude Code | `--model opus --dangerously-skip-permissions` (or `--permission-mode bypassPermissions`) |
| Codex | `--dangerously-bypass-approvals-and-sandbox` |
| OpenCode | `-m <provider/model> --auto` |
| Devin | `--permission-mode dangerous` |

Tracker resolution (step 3 of `fleet-dispatch`'s tracker section): Linear tools present → Linear; `gh repo view` succeeds and no Linear tools → GitHub, with labels `ready-for-agent`, `in-progress`, `in-review` as the state machine (`gh label list` to confirm what exists).
