# Shephrd

A native macOS window onto the coding agents running in herdr. Forked from Fleet HQ (a Slack-style PWA). The glossary
after "Shephrd's hierarchy" is Fleet HQ's and still holds, except where this section overrides it.

## Shephrd's hierarchy

Four levels: the **Supervisor** above three from the user's own words: "namespace orchestrator is the project folder level, project orch is each
feature/bug the user is working on, and then there are workers."

**Supervisor** (server level):
The one agent per Shephrd server, above the Workspace agents: Supervisor → Workspace agent → Project → Worker. It sees
every Workspace, opens or clones existing repos (never creates one) and sends **Supervisor instructions** to Workspace
agents (docs/adr/0006-supervisor-agent.md, 0008-supervisor-own-harness-and-role-split.md). It runs on its own harness
(default `claude-fable-5-2`, not eve), shapes the user's asks and asks a **planner Session** when it lacks context. It is not the old **PA**: the PA is Fleet HQ's retired assistant outside herdr.
_Avoid_: PA, HQ agent, master agent

**Supervisor instruction**:
A message the Supervisor sends to one Workspace agent, shown there marked `[from the Supervisor]`. It has a `kind` (`plan`,
`build` by default, `ask`) and a `subject`; the reply returns as a `[report]` carrying that subject, flagged when its turn was
mixed or failed. The Workspace agent decides what to do with it; capped per turn, per Workspace per hour and by one unanswered at a time.
_Avoid_: command, order

**Workspace agent** (namespace level):
The orchestrator of one **Workspace** (a repo folder), in the **manager role**: it runs Sessions and handles what goes wrong
(stuck work, failing checks, approvals) while the Supervisor shapes the user's asks. New installs and agents default to eve on SubQ. There is one Orchestrator per Workspace, found by the token
`shephrd_level=workspace` on its Lead pane or by the tab label `Workspace agent`, and it is always shown as the first tab. It can
read every Project agent and Worker in its Workspace and message any Project agent, through the `shephrd` MCP server.
_Avoid_: namespace orchestrator (in code), PA, supervisor (that word now means only the **Supervisor**, one level above)

**Manager role**:
What a Workspace agent does under the Supervisor: starts and watches Sessions, unblocks them, approves non-destructive prompts and
escalates product calls. It does not need a shaped request, but a Supervisor instruction arrives already shaped.

**Planner Session**:
A read-only Session (outcome `plan`) a Workspace agent starts when a Supervisor instruction has `kind: plan`. It never edits code or opens a PR;
its approaches come back to the Supervisor as a `[report]` and then as one decision card.
_Avoid_: planner agent (that is a **Planner agent**, a Spawned agent of fleet-planner)

**Project**:
One feature or bug the user is working on: any other Orchestrator (tab) in the Workspace. Its **Project agent** is the tab's
Lead agent. It is shown as one tab in the app, with its **Plan** beside its chat.
_Avoid_: project orch, channel, feature tab

**Worker**:
A Spawned agent (Fleet HQ's term) of a Project: a planner or task agent carrying a Parent stamp. Its Project agent and the
Workspace agent can read it; only its Project agent steers it.
_Avoid_: subagent (in code), child

**Plan**:
What a Project agent reports through `report_plan`: waves of **Todos** (one per ticket/Worker), pull requests, the root branch
and the PRD. Shephrd stores it (SQLite), since nothing in herdr holds it. The tab label's progress tag stays herdr's.

**Session todo list**:
The living list of items a Session's agent keeps through the `todo_*` MCP tools: written first when it starts something,
kept current, items declined with a written reason, never reported delivered with one open. The Workspace agent may edit any
Session's. Not the **Plan** (waves of Todos a Project reports through `report_plan`, one per Worker).
_Avoid_: checklist, task list

**Meeting**:
A slot on the "Today with agents" calendar with one agent: an `alignment` call, a `review` read-out, or a scheduled `run`
whose prompt Shephrd sends at its time. The user books it, or an agent does (`book_meeting`).

**Alignment interview**:
A voice call in which an agent asks the user one alignment question at a time (`ask_alignment_question`). The app speaks each
question and records the spoken answer, and the agent writes the answers into the PRD or plan (`finish_alignment`).

**Session**:
A piece of work the Workspace agent spawned for one feature or bug (it classifies every new request): a new herdr tab in
the Workspace running Claude Code in its own git worktree on a `feat/…` or `fix/…` branch, shown as a Project. In a repo
with no commits it runs in the primary checkout and doesn't commit. Older Sessions were their own herdr workspaces.
Closed (tab closed, worktree removed) when its request is delivered, after the Close check; automatically once its
**Outcome** is delivered. A Session ending a turn is not it being done: **done** follows its Outcome (a `pr` Session's PR
merged; a plan approved; ops done and verified; an answer delivered), with nothing still running (no live Workers, no
unfinished fleet run or plan).
_Avoid_: task tab, worker (a Worker is a Session's spawned agent)

**Outcome**:
What a Session ends in, declared when it is spawned and fixed for its life: `pr` (a code change; done when its PR
merges), `plan` (a plan or design doc the user approves or sends back; no PR), `ops` (an action done and verified, like a
TestFlight upload or a deploy, with the result recorded; a PR only if it needed a code change) or `answer` (research or a
question, done when answered). A non-PR Session hands its result over with `report_to_workspace` `delivered`; a
supporting PR merging never finishes it.
_Avoid_: deliverable type, task type (a Session's feature/bug **kind** is a different axis)

**Request**:
What you asked the Workspace agent, logged in the ledger with its refined prompt, the Session(s) it went to and the PRs
that came out.

**Needs you** (titled **Inbox** in both apps):
The right column of the Workspace agent tab: approvals, blocked agents, PRs to review, delivered plans to approve, ops
steps to do or results to check, answers to read, and Projects that ended a turn asking you something, one card at a
time, kept current by the server. A delivered Outcome stays until you decide on it.

**Recovery**:
A Needs-you card's failed action (a merge that conflicts, failing checks, a PR in the wrong Workspace) handed to the
Session it came from, once, before it reaches you. The card waits under "Agents fixing" and comes back when GitHub shows
it fixed, or with what was tried and the one thing only you can do.

**Data source**:
A production signal a Workspace's code reports to (Sentry, Vercel, PostHog, Shephrd's own journal, …), found by the
detector in the repo and then connected (Composio, a key, or local) or declined ("Not this one", per Workspace and kind).
Never holds a secret (docs/adr/0007-prod-watch.md).
_Avoid_: integration, monitor

**Anomaly**:
Something a **Data source** shows going wrong in production: a new error group, an error-rate spike, a crash-free drop, a
latency regression, a failed deploy or a volume drop. Deduped by fingerprint; it moves open → researching → triaged →
fix-ready or issue-opened, and the user decides on the card. Nothing it triggers ever merges or deploys by itself.
_Avoid_: incident, alert

**Prod watch**:
The server-owned scanner over a Workspace's **Data sources** that raises **Anomalies**, with its own switch (Off /
Detect-only / On, default Detect-only), separate from the **Supervisor**'s. The Workspace agent runs the follow-up
(research Session, fix Session or issue) from a `[prodwatch]` brief.
_Avoid_: monitoring, observability

**Feedback**:
A problem a Session or Worker flags to the Workspace agent with `submit_feedback` — stuck in a loop, repeated failures,
or something weird in the tooling, environment or setup that doesn't work as it expects. Stored (`feedback_reports`),
triaged by the Workspace agent (`triage_feedback`: valid ones get a fix Session or more context sent to the Session
that owns the problem), and shown to the user as an informational `report` "Needs you" card until dismissed.

**Overview**:
The home screen (the iPhone's first page, the Mac sidebar's first entry): the **Supervisor** chat, then "Needs you" across every
Workspace, then one **Standup** per project (Workspace folder). Its entry reads "Supervisor chat + Standup subtab".

**Standup**:
One project's short update, about the project as a whole rather than per Session: done since the last standup (the last
24 h: merged PRs and delivered work), doing now, needs you / blocked, next. One per Workspace with live agents or recent
work, built from the facts of every agent in it (and its ledger) and summarised by one cheap model call per Workspace,
rewritten only when those facts change or every 30 minutes.

**Call**:
A live voice conversation with a Workspace's agent, started by tapping the project's standup card (Mac and iPhone). The
agent knows the standup facts, Needs-you cards and Sessions, can read and message Sessions, answer cards and hand work
to the Workspace agent, always after a spoken yes; it can't merge or close. Capped at 30 minutes; when it ends, a
summary goes into the Workspace agent chat.
_Avoid_: voice mode (that is the Alignment interview), phone call

**Routine**:
A yes/no check an orchestrator registers while it waits ("is PR #19 merged?", "has the dispatch merged all 17 tickets?").
Shephrd re-runs it on a timer (a PR check via gh, anything else via one cheap model call that must answer true or false)
and pings the Workspace agent to look again the moment it is true.
_Avoid_: poll, cron, watcher

**Session health check**:
A built-in reminder per Workspace (every 2 h, pausable) that classifies each active Session as moving, stuck, waiting on
you or done, and wakes the Workspace agent only with what changed. A known blocker is re-surfaced at most once a day.
_Avoid_: sweep

**Live activity**:
What each Claude Code session is doing right now, pushed by the shephrd plugin's hooks (prompts, tool calls, commits,
pushes, test runs, waits), not inferred from status polls.

### Resolved

- The Workspace agent runs headless in the Shephrd server (Claude Agent SDK), not as a Claude Code tab (docs/adr/0005).
- "Supervisor" means only the server-level agent above the Workspace agents (docs/adr/0006); the Workspace agent is not a supervisor.
- "namespace" in the user's brief means the repo-folder level, which is Fleet HQ's **Workspace**. Its orchestrator is the
  **Workspace agent**. The PA (one global assistant outside herdr) stays in the server, but it is not the Workspace agent and
  the Mac app doesn't show it.

# Fleet HQ glossary

A Slack-style window onto the coding agents running in herdr. Each herdr workspace is shown as a Slack workspace, so you can read and talk to its agents like chat channels.

## Language

### Places

**Workspace**:
A herdr workspace in a primary checkout (such as `wH` "lumen-app"), shown as one Slack workspace in the rail.
_Avoid_: Namespace, repo, project

**Worktree workspace**:
A herdr workspace that fleet-dispatch creates on a linked git worktree to host a **Task agent**. It is never shown as a **Workspace**.
_Avoid_: Ticket workspace, dispatch workspace

### Agents

**Intake triage**:
The one decision taken on a new request before any Session exists: `direct` (small, cosmetic or single-surface: one Session straight away) or `planned` (non-trivial, multi-part or ambiguous: fleet-planner first). A cheap model decides, a deterministic heuristic when it is unavailable. Recorded on the ledger request (`RequestRecord.triage`: class, reason, source, request id).
_Avoid_: Routing, classification (that is `feature`/`bug`)

**Plan registry**:
The durable list of plans fleet-planner produced, one per request: where it lives (artifact or file), the tickets it covers and its status `draft` → `approved` → `dispatched` → `done`. Planner-first is enforced against it: a `planned` request's executing Session cannot start until its plan is approved.

**Approval policy**:
Which steps a fleet run takes without asking the user (plans, review workflows, subagent fan-outs, test and build runs, ticket-PR merges into a fleet root branch) and which are the user's hard rules (merge to main, production deploy, creating a repository, destructive prompts). See `docs/approval-policy.md`.

**Orchestrator**:
A tab in a **Workspace** on the project's primary checkout; each one is a chat channel.
_Avoid_: Main agent, lead, channel

**Lead agent**:
The leftmost agent without a **Parent stamp** in an **Orchestrator**'s tab; it receives that Orchestrator's **Messages** by default.
_Avoid_: Primary agent, owner

**Co-located agent**:
Any other agent without a **Parent stamp** in the same tab as a **Lead agent**; it is a member of the channel and is addressed by `@name`.
_Avoid_: Sibling, helper

**Spawned agent**:
An agent launched by an **Orchestrator** to do part of its work; it is counted on its orchestrator, not given its own channel.
_Avoid_: Worker, subagent, child

**Planner agent**:
A **Spawned agent** from a fleet-planner run. It sits in a pane beside its orchestrator, in the same tab, and works read-only.
_Avoid_: Researcher

**Task agent**:
A **Spawned agent** from a fleet-dispatch or fleet-deploy run. It implements one ticket in isolation, in a **Worktree workspace** or a cloud sandbox, and delivers one PR.
_Avoid_: Worker, ticket agent

**Parent stamp**:
The declaration a spawner writes onto a **Spawned agent**'s pane, naming its **Orchestrator** and whether it is a **Planner agent** or a **Task agent**.
_Avoid_: Tag, label, parent link

**Planner declaration**:
A count an **Orchestrator**'s lead pane carries while a planning run executes in-process, standing in for **Planner agents** that have no pane of their own.
_Avoid_: Planner tally, planner token

**Spawn count**:
The number of **Spawned agents** an **Orchestrator** has right now, split into **Planner agents** and **Task agents** with their live status.
_Avoid_: Children, agent count

**Fleet run**:
One fleet-planner, fleet-dispatch or fleet-deploy execution by an **Orchestrator**, from launch until it is done, including review.
_Avoid_: Job, batch, wave (a wave is one step inside a dispatch run)

**Broken spawned agent**:
A **Spawned agent** that ended or stalled before its work was finished. Only its **Orchestrator** can judge this, from its reports, commits and PRs.
_Avoid_: Dead agent, crashed agent, stuck agent

**Unattributed agent**:
An agent in a **Worktree workspace** with no **Parent stamp**, so its **Orchestrator** is unknown.
_Avoid_: Orphan

### Talking to agents

**PA**:
Your personal assistant: your own Claude Code or Codex, driven by Fleet HQ, that reads across all the agents' panes to summarise and explain their status and carries out general tasks by coordinating the **Orchestrators** for you.
_Avoid_: HQ agent, assistant, bot. Not the **Supervisor**, which is Shephrd's server-level agent

**Message**:
Text the user sends to an **Orchestrator**, submitted into its herdr pane as a prompt, as if typed and followed by Enter.
_Avoid_: Command, input

**Group chat**:
The one chat per **Workspace** where **Updates** from all its **Orchestrators** appear and where you talk to the **PA** about that **Workspace**.
_Avoid_: #fleet-updates, feed, namespace chat

**Update**:
A post in the **Group chat**, made on an **Orchestrator**'s behalf, that reports its progress or asks for you. Routine replies are not Updates.
_Avoid_: Feed post, event, notification

**Status check**:
A periodic look (every 5 minutes) at one **Orchestrator**'s recent state: a short digest classified locally by **Laya**, with hard facts from herdr overruling it, into a **Verdict**.
_Avoid_: Poll, heartbeat, health check

**Laya**:
The local decision model (Convai's open System-1 model, run on ONNX Runtime) that classifies each **Status check**'s digest. It is on by default. It answers which **Verdict** fits and whether the **Lead agent**'s last message is asking you something.
_Avoid_: Needle, classifier, the model

**Verdict**:
The result of a **Status check**: what state the **Orchestrator** is in, with its confidence and its source (**Laya**, or a fact that overruled it), and whether to take an action, post an **Update**, or do nothing.
_Avoid_: Classification, label, status

**Standing instructions**:
The limits the **PA** is told to keep. Fleet HQ does not enforce them; the **Group chat** log is how you check them.
_Avoid_: Policy, guardrails, rules

**Progressing** / **Needs-you** / **Stalled** / **Run-done** / **Resting**:
The five **Verdicts**. **Progressing**: its agents are working and something moved. **Needs-you**: its lead or a **Spawned agent** is blocked or waiting on you. **Stalled**: a **Fleet run** is active but nothing has moved for 30 minutes. **Run-done**: its **Fleet run** reached a terminal stage. **Resting**: idle, with no active **Fleet run**.
_Avoid_: Healthy, stuck, idle, finished (as Verdict names)

**Revive request**:
A **Message** to an **Orchestrator** asking it to check its own **Spawned agents** and revive the broken ones, by prompting live panes and relaunching gone ones.
_Avoid_: Restart, resurrect, retry

## Relationships

- A **Workspace** is exactly one herdr workspace. Two workspaces on the same repo are still two **Workspaces**.
- A **Workspace** has zero or more **Orchestrators**, one per tab.
- An **Orchestrator** has zero or more **Spawned agents**, each of which is either a **Planner agent** or a **Task agent**.
- A dispatched **Task agent** lives in exactly one **Worktree workspace**. A deployed one lives in a pane in its **Orchestrator**'s tab, SSH'd into a sandbox.
- A **Spawned agent** belongs to the **Orchestrator** named in its **Parent stamp**, and to no other.
- A **Planner agent** is counted either by its own **Parent stamp** (it has a pane) or through its **Orchestrator**'s **Planner declaration** (it runs in-process), never both.
- An agent without a **Parent stamp** is never assigned to an **Orchestrator** by guesswork.
- An **Orchestrator** has exactly one **Lead agent** and zero or more **Co-located agents**. A tab with no agent is not an **Orchestrator** until an agent starts in it.
- An **Orchestrator**'s channel interleaves the conversations of its **Lead agent** and **Co-located agents**.
- A **Spawn count** covers live agents only. Spawned agents that are finished or gone are not counted, and the run's total lives in the **Orchestrator**'s tab label.
- A blocked **Spawned agent** marks its **Orchestrator** as needing you.
- A **Revive request** goes to one **Orchestrator**, which decides what counts as a **Broken spawned agent** and does the reviving. Fleet HQ never revives a **Spawned agent** directly.
- An **Update** comes from a **Status check** of its **Orchestrator**. It is expected when an **Orchestrator**'s fleet progress (tab label) changes, when its **Lead agent** or any of its **Spawned agents** needs you, when a PR is opened in its **Fleet run**, when one of its **Spawned agents** finishes its job, and when its **Fleet run** is done, including review.
- An **Orchestrator**'s routine turns stay in its own channel and never reach the **Group chat**.
- The **PA** is not an **Orchestrator**. It lives outside herdr and has no tab.
- The **PA** runs on one agent you choose once for all of Fleet HQ (Claude Code by default when both are installed). A repo's fleet recipe never changes it, and switching agent starts the **PA**'s memory fresh.
- There is exactly one **PA**, with one continuous memory across all **Workspaces**. You can reach it from any **Workspace**, and it focuses on that **Workspace** unless you ask about everything.
- A **Status check** is local and cheap and covers every **Orchestrator**. It wakes the **PA** only when its **Verdict** calls for an **Update** or an action. The **PA** is also woken whenever you talk to it.
- Every **Orchestrator** gets a **Status check** every 5 minutes, including **Resting** ones.
- Facts overrule **Laya**. A blocked **Lead agent** or **Spawned agent** makes the **Verdict** **Needs-you**, and a terminal tab tag (`[done N/N]`, `[failed k/N]`) makes it **Run-done**. With no active **Fleet run** a **Verdict** is never **Stalled** or **Run-done**, and **Stalled** also needs 30 minutes with nothing moving. Otherwise **Laya**'s answer stands.
- When **Laya** can't run, **Status checks** use facts only, and Fleet HQ says so.
- You can mark a **Verdict** wrong. Every digest, **Verdict** and correction is logged locally, to measure **Laya** and train it later.
- **Needs-you** and **Run-done** always produce an **Update**. **Stalled** wakes the **PA**, which may send a **Revive request**. **Progressing** produces an **Update** only when the fleet progress changed. **Resting** produces nothing.
- The **PA** writes the text of every **Update** and carries out every action a **Verdict** calls for.
- The **PA** acts through Fleet HQ's own tools first, and falls back to the raw herdr CLI and its shell only when those tools can't do the job.
- The **PA**'s **Standing instructions**: unprompted, it sends an **Orchestrator** only a **Revive request** or a progress nudge, at most once per **Orchestrator** per hour. Nothing enforces these instructions; they are what the **PA** is told to do.
- A blocked prompt is answered only by you, or by the **PA** when you tell it to. This is a **Standing instruction** for the **PA** and a hard rule for **Status checks**.
- Every command the **PA** runs through its raw-CLI fallback is announced in the **Group chat** as it runs, marked prompted or unprompted.
- Anything you type in a **Group chat** goes to the **PA**, which answers there. A message that starts with `@name` goes straight to that **Orchestrator** instead.
- You can reach an **Orchestrator** in two ways: directly with a **Message**, or by asking the **PA**, which then messages it for you.
- A **Message** goes to exactly one agent: the **Lead agent**, unless it `@mentions` a **Co-located agent**.

## Flagged ambiguities

- "namespace" was used for the Slack-workspace concept. Resolved: the term is **Workspace**, and it means a herdr workspace, not a repo. The first build grouped herdr workspaces by repo; that is wrong.
- "workspace" names both the herdr concept and the Slack concept. Resolved: they are deliberately the same thing, except that **Worktree workspaces** are excluded.
- The first build's Group chat had "note" and "broadcast" modes. Resolved: both are dropped. You ask the **PA**, and it coordinates the **Orchestrators** and confirms who answered.
- Updates were first derived by Fleet HQ from status changes, then briefly defined as pushed by the **Orchestrator** itself. Resolved: a **Status check** writes them on the **Orchestrator**'s behalf. Orchestrators are push-driven and never wake on a timer, and a raw status change is not evidence of progress.
- "orchestrator" was used for an agent. Resolved: an **Orchestrator** is a tab, and the agents in it are what you talk to. The first build made one channel per agent pane, so a tab with two agents showed as two channels; that is wrong.
- The first build shows worktree agents as "Workers" in the sidebar. Resolved: they are **Task agents**. They aren't listed, only counted on the **Orchestrator** that spawned them.

## Example dialogue

> **Dev:** "The CAP-1336 tab has the lead claude pane plus three planner panes on the right. Is that four **Orchestrators**?"
> **Utkarsh:** "No, it's one **Orchestrator**, because it's one tab. The three planners carry a **Parent stamp**, so they're **Spawned agents** and only show in its **Spawn count**."
> **Dev:** "Its dispatch has been quiet for 40 minutes and one **Task agent**'s pane is gone. Does Fleet HQ relaunch it?"
> **Utkarsh:** "Never directly. The **Status check** reaches **Stalled**, the **PA** wakes up and sends the **Orchestrator** a **Revive request**, and the **Orchestrator** decides what's broken. The **PA** announces that in the **Group chat**."
> **Dev:** "And if I type 'everyone rebase on the root branch' in the **Group chat**?"
> **Utkarsh:** "That goes to the **PA**, which messages each **Orchestrator** and tells me who confirmed. If I want one of them directly, I start with `@name`."

