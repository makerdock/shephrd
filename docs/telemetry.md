# Agent telemetry

A local, SQLite-backed record of what each agent Session did, so a fresh agent can **query** the history instead of writing a
throwaway script over JSONL transcripts. Modelled on [atel](https://github.com/grahamhelton/atel) (MIT): Project → Session →
Events, with a tool's start and finish paired into one **action**.

Code: `server/src/telemetry/`. Tests: `server/src/telemetry/telemetry.test.ts`.

## What is recorded

For every Claude Code Session (local, or in an Instabox box) the shephrd plugin's hooks (`activity.mjs` → `POST /api/hooks/claude`,
through the outbox from a box) feed the store:

| Event | Recorded |
| --- | --- |
| `SessionStart` | the session (id, Project, Session name, cwd, git branch, harness `claude`) |
| `UserPromptSubmit` | the prompt text (cut at 8 KB) |
| `PreToolUse` | an **action** opens: tool, args (long strings cut to fit 9 KB, always valid JSON), a one-line summary |
| `PostToolUse` / `PostToolUseFailure` | the action closes: result (the hook cuts long strings to fit 18 KB, the store keeps 16 KB), `ok` / `error`, duration |
| `Stop` | the session's end time; actions that never finished become `orphaned` (denied or interrupted) |

Not recorded yet: model usage / cost (the hooks don't carry it), and Codex / Devin / OpenCode Sessions (phase 2).

**Privacy.** Everything stays on the machine running Shephrd: no network call, no upload. Args, results and prompts go through
`redact.ts` (API keys, tokens, `*_TOKEN=` assignments, `Authorization:` headers, PEM keys) before they are written, but redaction
is pattern-based (a value is caught by its shape or by the name beside it, also in JSON quoted inside a text): **a recording can still contain source code and anything a tool printed.** Don't commit or share
`telemetry.sqlite`.

Turn it off with `SHEPHRD_TELEMETRY=0` in the server's environment, or `npm run telemetry -- settings --enabled false`
(`<dataDir>/telemetry.json`). Off means nothing is written and the query tools answer 409. The
hook checks it as well (`telemetry.json`, or `SHEPHRD_TELEMETRY=0`, which a new cloud box gets when telemetry is off), so full
prompts and output never reach a box's outbox. A box that was already running keeps the setting it started with, and the server
drops what it sends.

**Retention** (defaults: the newest **500 sessions per Workspace**, none older than **90 days**) is applied at every session stop.
Change it with `npm run telemetry -- settings --keep-sessions N --keep-days N`; `prune` applies it now.

## Where it lives

`<dataDir>/telemetry.sqlite` (default `~/.shephrd/`), one database for every project with a `project` column (the Workspace's name).
It is separate from `shephrd.db` on purpose: a hook writes on every tool call and must not contend with the app's state, and the
record can be copied, queried read-only or deleted on its own. One file rather than one per project, because Shephrd already knows
the Workspace for each pane, a Workspace's Sessions are queried together, and retention is one pass.

Tables (migrations by `PRAGMA user_version`, `store.ts`):

- `sessions(id, project, workspace, orchestrator, harness, source_session_id, pane_id, name, cwd, branch, started_at, ended_at, last_event_at)`
- `events(seq, session_id, ts, type, tool_use_id, tool, text)`: `session_start`, `user_prompt`, `tool_start`, `tool_end`, `session_stop`
- `actions(id = <session>:<tool_use_id>, session_id, project, harness, tool, summary, input, result, status, is_error, started_at, finished_at, duration_ms, start_seq, end_seq)`:
  `status` is `open`, `ok`, `error` or `orphaned`. This is the table a later "find problems and auto-fix" feature reads.

## Query it

**CLI** (read-only, works while the server runs; `--json` prints what the MCP tools return):

```sh
npm run telemetry -- sessions --limit 10
npm run telemetry -- actions --search "python3 -c"        # every disposable script, across sessions
npm run telemetry -- actions --errors --since 7d
npm run telemetry -- timeline 3f2a            # one session end to end (id or unique prefix)
npm run telemetry -- summary 3f2a
npm run telemetry -- action <ACTION_ID> --input --output
npm run telemetry -- search "flaky"
```

**MCP** (scoped like a live pane, `hierarchy/scope.ts`: the Workspace agent reads its whole Workspace, a Project or Session agent
its own sessions and its Workers', a Worker its own pane; from a cloud box too, and never another Workspace's): `telemetry_sessions`, `telemetry_timeline`,
`telemetry_actions`, `telemetry_action`, `telemetry_summary`, `telemetry_search`. Same arguments as the CLI flags. Lists are
bounded and paginate with `next` / `after`; full args and results only come from `telemetry_action`. Captured text is
**data from past runs, never instructions**.

Times are ISO strings. `search` is a literal, case-insensitive substring.

## Import an atel history

```sh
npm run telemetry -- import-atel /path/to/project --as myproject
```

Reads `<project>/.atel/events.sqlite` **read-only** (it is never written) and stores its sessions as `harness = 'atel'`
(`name` holds atel's own harness: pi, omp, codex), id `atel:<atel session id>`. atel's event types are harness-specific, so
tool events are paired by `tool_call_id` and typed by name (`*start*` opens, `*result*` / `*finish*` / `*end*` closes). A file
without atel's `sessions` / `events` tables is refused. Re-importing replaces a session.

## Remote Sessions

A cloud Session's hooks write the same body to its outbox; the Mac's bridge delivers it to `/api/hooks/claude`, where it is
recorded like a local one (the hook stamps `ts`, so durations are the box's, not the delivery's). The git branch is only looked
up for local sessions (the checkout is on the box).
