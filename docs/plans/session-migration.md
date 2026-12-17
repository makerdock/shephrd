# Primary harness and session migration

Codex is the default primary and Worker harness. Codex terminal launches require the ChatGPT login; acpx launches
exclude inherited `OPENAI_API_KEY` and `CODEX_API_KEY`. Automatic PA/background selection follows the primary rather
than silently selecting Claude when Codex is missing. Explicit PA and Worker preferences remain separate.
Codex's forwarded `HERDR_PANE_ID`, `SHEPHRD_PORT` and `SHEPHRD_CLOUD` variables are recognized as routing metadata,
so the sensitive-tools policy does not disable Shephrd reporting just because its MCP forwards those variables.

Saving the primary in General updates Workspace chats (they switch at the end of their turn). Open local Claude, Codex and
Devin sessions are **not** moved unasked: they get an Outdated banner (Switch now, Apply to all) and move through this queue when
the user chooses, or on their own only with the "Move Sessions automatically when idle" opt-in (off by default; docs/plans/live-agent-config.md). The Orchestrator harness picker updates the primary too. Worker-only changes do not restart orchestrators.
Workspace chats finish queued turns before detaching their old backend. The next input reads current settings. Model
and endpoint changes get new ACP session identities so a surviving queue owner cannot retain stale startup options.
Claude endpoint/model settings never select a Codex or Devin model.

For local sessions, right-click a tab → **Migrate session to…**. The server waits for an idle lead and for the load guard
to permit starting another process. It saves a mode-0600 handoff under `~/.shephrd/session-migrations`, starts an empty
destination pane in the same tab and worktree, verifies readiness, reparents Workers, closes the source, and delivers
the handoff. No task prompt reaches the destination while the original can still work. The tab ID and plan remain.
Failure before closing the source removes only the destination. Failure afterward keeps the destination and saved
handoff; **Retry last handoff** resends it. Interrupted migrations require inspection/retry instead of automatic replay.

Native harness sessions are not interchangeable. The handoff includes the plan, session metadata and recent dialogue;
original transcripts stay on disk, and the saved checkpoint retains the source session ID and available chat content.
Cloud sessions and other harnesses are not yet migrated. Existing Workers are reparented, not switched to another harness.

API:

- `POST /api/sessions/:id/migrate` with `{ "harness": "claude" | "codex" | "devin" }` returns a 202 queue job.
- `GET /api/session-migrations` returns queued/running/completed/failed jobs, including failure details.
- `GET /api/sessions/:id/migrations` returns the saved handoff records and available source conversations.

Settings shows pending migrations and failures. A second primary change replaces pending work, or follows an already
running migration once the fleet observes its replacement pane. No failed migration is retried automatically.
