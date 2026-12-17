# Applying agent config changes to running agents

Status: built. Plan page: artifact art-5ea44b465b47 (approved).

When Settings → General → Agents changes, running agents move onto the new config:

- **Workspace agents switch by themselves** at a turn boundary (`reconfigure()`: nothing queued, no open approval; never mid tool call,
  no lost input). State is in `WorkspaceAgentState.config` (`switching`, what it waits on, `stalled` after 10 min, never forced).
  The conversation is handed over across drivers (a native session id never resumes on another driver; a model change on the SDK or
  eve resumes the same session).
- **A bad config never stops anything.** `config-preflight.ts` checks the CLI, the eve key and (model route) the endpoint before a
  write: 422, nothing saved. A config that fails before its first good turn is replaced by the last good one (`last-good.ts`).
  A switch that worked and later fails is never reverted by the server: the Mac offers one-click Revert (`POST /api/orchestrator/revert`).
- **Sessions never move unasked.** A local Session on another harness than the primary is *Outdated* (derived, `GET /api/agent-config`).
  The banner offers Switch now / Apply to all (the migration queue: each moves when idle). Opt-in "Move Sessions automatically when
  idle" (off by default) restores the old behaviour.
- **Out of v1:** Workers (finish where they started; new ones use the Worker harness), cloud boxes (Claude Code only, no orchestrator
  config reaches them), the iPhone banner.
