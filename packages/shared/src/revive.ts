/**
 * The standard Revive request: the 2026-09-26 procedure, in the user's own wording. Keep it verbatim.
 * You can edit it before each send in the Revive panel, but the default text never changes here.
 */
export const REVIVE_REQUEST = `check on any subagents you dispatched recently (worktree agents, herdr panes, Workflow runs) and revive the ones that ended before their work was finished.

1. List every subagent you launched in this session. For each one, check if it is still live: herdr agent list (status, and "esc interrupt" in the pane footer via herdr agent read <pane> | tail -20 is the only reliable liveness signal), plus git -C <worktree> log origin/main..HEAD, git status, and gh pr list --head <branch>.
2. Live and making progress: leave it alone. Do not disturb a healthy agent.
3. Ended or stalled with work unfinished (pane gone, idle with no report, empty report and no commits, or a report that does not match the ticket): revive it. If the pane still exists, send a fresh herdr agent prompt telling it to continue. If the pane is gone, relaunch in the SAME worktree the fleet-dispatch way (fleet-task skill, repo .fleet recipe), with a handoff prompt covering the ticket, what is already committed or pushed, and what is left. Never start a second agent on a worktree that already has a live one.
4. Before resuming, re-evaluate: re-read your plan and objective, compare them with what actually landed (merged PRs, open PRs, commits on the worktree branches, current main), then resume from where things really stand. Drop, re-scope or re-order slices that are already done, obsolete or superseded, and update your tab label and the ticket statuses to match.

What this does not change: all existing rules still apply. Code changes happen in worktrees, never in the primary checkout. This is not approval for prod deploys, release or prod-v tags, migrations, trades or payments. If a slice is blocked on a decision only Utkarsh can make, stop and ask instead of guessing. If you dispatched no subagents, or they all finished and landed, no action needed.

Reply in your terminal with one line per subagent: <ticket or branch> live | revived | finished | dropped (reason). Say "no subagents" if you dispatched none.`;
