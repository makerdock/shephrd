---
name: fleet-review
description: |
  Review a wave of ticket PRs before they land on the fleet root branch: fan out a subagent per PR per dimension (correctness against the ticket, tests and verification, scope and conventions), then measure a safe merge order by simulating each pairwise landing with git merge-tree. Use when fleet-dispatch hands a wave of more than two PRs, or any wave with real shared surface, to review, or when told to use the fleet-review skill. Read-only; it reports and recommends, the orchestrator lands.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Fleet review

You review one wave's PRs (all targeting the run's root branch) and return a verdict per PR and a merge order. You change no code and merge nothing; `fleet-dispatch` §10 lands.

## Approval policy: do not stop on non-destructive steps

You run unattended under Shephrd; the Workspace agent approves on the user's behalf (full policy: `docs/approval-policy.md`). Never wait on the user for: plans, preflights and breakdowns (post them as a notice and carry on), review workflows and subagent or Worker fan-outs, test, typecheck and build runs, and merging a ticket PR into a fleet root branch (`fleet/…`) once it is green.

Only these go to the user, batched into one ask while unaffected work keeps moving: merging to `main` (including the final root → `main` PR), a production deploy, creating a repository, a destructive permission prompt (force push, reset or clean, deleting branches or worktrees outside the documented cleanup, `rm -rf`), a missing credential, a material product decision. If a permission or tool check blocks a non-destructive step, report that the allowlist needs fixing instead of queueing it on the user.
Review fan-outs, subagents and test/build runs are part of this skill and need no approval. The run's preflight already covered them; if the orchestrator told you the run is preapproved, that is the same.

## 1. Gather

For each PR: `gh pr view <n> --json number,title,body,baseRefName,headRefName,files,statusCheckRollup,mergeable`, the diff (`gh pr diff <n>`), and its ticket (acceptance criteria, `Touches`). Confirm every PR's base is the root branch; a PR into `main` is out of the run's scope, flag it and stop reviewing that one.

## 2. Fan out: one subagent per PR per dimension

Per PR, three independent reviewers (about 3N agents, plus one for the order), each given only the ticket, the diff and its dimension:

1. **Correctness**: does the diff do what the ticket says, with no bug in the changed paths; does it match what the PR claims. Re-run the claimed verification yourself (tests, typecheck, build) in a checkout of the PR head, and report real output, not the PR's say-so.
2. **Scope and collisions**: only files in the ticket's `Touches`; no drive-by edits; no overlap with sibling PRs that would conflict or silently change each other's behaviour.
3. **Conventions and docs**: the repo's own rules (`CLAUDE.md`), docs and wire mirrors updated in the same PR, no loosened guards.

Each returns findings as `{severity: blocker|should-fix|nit, file, line, what, evidence}`. Verify a blocker yourself before reporting it.

## 3. Measure the merge order

Do not reason about order, measure it. For every pair of PRs, simulate landing both: `git fetch origin pull/<n>/head:pr-<n>`, then `git merge-tree --write-tree --name-only <root> pr-<a>` and again with the result against `pr-<b>`; a non-empty conflict list is a collision. Order the PRs cheapest conflict first, hardest last, and name for each later PR what it must rebase over.

## 4. Return

One report: per PR a verdict (**land**, **land after fixes** with the fixes, or **hold**), the findings, the measured order with the collision pairs, and the exact commands you ran with their results. Blockers go back to the ticket's agent through `fleet-dispatch`; you do not message the user. Merging a ticket PR into the root branch after a green review is non-destructive and the orchestrator does it without asking; the final root → `main` PR is the user's.
