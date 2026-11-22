# Spawners stamp the parent pane; Fleet HQ never infers parentage

Fleet HQ counts the **Spawned agents** of each **Orchestrator**, but herdr has no parent/child link, and the fleet skills kept the parent's pane ID only inside the child's launch prompt. So we added a contract: every spawner (fleet-planner, fleet-dispatch, fleet-deploy) runs `herdr pane report-metadata <child> --source fleet --token fleet_parent=<orchestrator-pane> --token fleet_role=planner|task`, and Fleet HQ reads `tokens.fleet_parent` / `tokens.fleet_role` from the snapshot. An agent without a stamp is shown as unattributed, never guessed.

## Considered Options

- **Parse the launch prompt from the child's transcript.** Needs no skill changes, but it only works for Claude transcripts and it is exactly the inference fleet-researcher forbids.
- **Infer from topology** (same tab means planner, worktree branch means task). Two orchestrators dispatching at once can't be told apart, and fleet-deploy's task agents sit in the orchestrator's own tab.

## Consequences

- The contract spans the fleet-skills repo, capacitr-app's `docs/skills/fleet-orchestration.md`, and this repo. Changing a token name means changing all three.
- Agents launched before this change, or by hand, are always unattributed.
- Planners that fleet-planner runs in-process through Claude Code's `Workflow` tool have no pane. The orchestrator declares them on its own pane as `fleet_planners=<2N+1>` for the length of the Workflow call. The count covers the whole run, not only the planners alive at that moment, because the orchestrator cannot touch herdr while the Workflow runs.
