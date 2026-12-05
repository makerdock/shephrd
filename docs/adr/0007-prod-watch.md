# 0007 — Prod watch: a server-owned scanner over a Workspace's production data sources

## Context

Agents ship code, but nothing watches what happens to it in production. The signals exist (Sentry, Vercel, PostHog,
Shephrd's own prod journal, …) and the user only sees them when they go looking. The approved plan is
`docs/plans/prod-watch.md`.

## Decision

- **A server-owned scanner, no model on the hot path.** `server/src/prodwatch/` detects sources, ticks every 60 s, keeps
  baselines, dedupes, enforces budgets and stores anomalies. It calls no model. Models only appear after an anomaly
  exists.
- **The Workspace agent owns the lifecycle** inside one Workspace. The server sends it a `[prodwatch]` brief (like
  Routines' `[report]`, not the Supervisor's instruction path); it spawns the research Session (outcome `answer`), then a
  fix Session (outcome `pr`) or opens an issue. Research and fix run as cloud Sessions on Instabox.
- **The Supervisor only reads.** It gets read tools (`list_data_sources`, `list_anomalies`), a line in its context and a
  digest when anomalies pile up (≥ 3 open, or one unanswered > 24 h, or an unconnected source due its 14-day nudge;
  at most one digest turn a day). It starts and scans nothing; the digest turn is one of its 60 daily turns and never
  runs while its kill switch is Off.
- **Its own switch**, independent of the Supervisor's kill switch: **Off** (nothing scans), **Detect-only** (finds
  sources and offers to connect; no anomaly cards, no Sessions) and **On**. The default is Detect-only.
- **Nothing ever auto-merges, auto-deploys or auto-reverts.** Merging is the user's click.
- **Secrets never leave the server.** Tokens live in Composio, `<dataDir>/.env` or the secrets registry. Anomalies, SSE,
  logs, cards and the Swift models carry none. Logs are untrusted: redacted, length-capped and fenced as data.
- **`server/src/http/guard.ts` is unchanged**; Prod watch adds no unauthenticated route.
- **Data:** SQLite tables `data_sources`, `anomalies`, `prodwatch_budget`, `prodwatch_settings`. Wire types in
  `packages/shared/src/prodwatch.ts`, mirrored in `mac/…/Models/ProdWatch.swift` (also in the phone).

Defaults taken for the open questions:

1. **Q1** Detect-only is the default mode until a source is connected.
2. **Q2** Issues are created automatically only on private repos, with redacted excerpts. Public repos get an "Open
   issue" button.
3. **Q3** 3 research Sessions a day, 1 per Workspace.
4. **Q4** The fix PR is prepared automatically for small anomalies but never merged.
5. **Q5** "Not this one" is per Workspace and kind.
6. **Q6** Connect through Composio first, then an API key.
7. **Q7** Redacted logs may go to the model. Secrets never do.

## Consequences

- Scanning is cheap and predictable: caps and backoff bound it, and a failing source goes to `error` quietly.
- The anomaly pipeline reuses the Workspace agent, Needs-you cards and Outcomes rather than adding a new agent.
- The first 24 h after connecting a source is baseline learning, so a new connection is quiet.
- Detect-only by default means installing Shephrd never spawns paid Sessions on its own.
