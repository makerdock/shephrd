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

1. **Q1** Detect-only is the default mode until a source is connected (the default stayed Detect-only: installing Shephrd never spawns a Session).
2. **Q2** Issues are created automatically only on private repos, with redacted excerpts. Public repos get an "Open
   issue" button.
3. **Q3** 3 research Sessions a day, 1 per Workspace.
4. **Q4** The fix PR is prepared automatically for small anomalies but never merged.
5. **Q5** "Not this one" is per Workspace and kind.
6. **Q6** Connect through Composio first, then an API key.
7. **Q7** Redacted logs may go to the model. Secrets never do.

## What was built

All of it is server code under `server/src/prodwatch/` (routes in `docs/API.md` "Prod watch"; files in `docs/overview/STRUCTURE_SERVER.md`):

- **Sources.** A deterministic repo detector (`detect.ts`, `signatures.ts`; `.env` is never read, `.env.example` only for variable names) writes `data_sources` rows on Workspace added, daily, a manifest change and a merge. Adapters, one file each: `shephrd-journal` (always on for the Shephrd repo, Linux), Vercel, Sentry, PostHog, Datadog, Better Stack, Axiom, Supabase and Cloudflare, all read-only, one fixed host each, sharing `adapter-kit.ts` (cleaning, per-source backoff and per-day call cap). Firebase Crashlytics and App Store Connect (T13) were optional and are not built.
- **Connect.** One card per detected source and Workspace (Connect / Not this one), **Composio first, then an API key** (`request_secret` into `<dataDir>/.env` and the secrets registry; the scanner reads it server-side with `keyValue(id)`). "Not this one" is stored **per Workspace and kind** and reversible. An unconnected source is re-nudged at most every 14 days, only through the Supervisor digest. The Composio tool slugs for **Sentry, PostHog, Supabase and Cloudflare are unverified and OFF** (`COMPOSIO_SLUGS_VERIFIED = false`: no such slug is in the repo); those sources connect with an API key. Vercel's Composio slug allowlist is exact and read-only.
- **Scan.** One 60 s tick, one source at a time, no model. Baselines, spikes, cooldown and regression, a 24 h learning window, 3 cards per Workspace per day and a digest, post-deploy windows at +5, +15 and +60 min (`deploys.ts`).
- **Pipeline** (mode `on` only). A card and a `[prodwatch]` brief to the Workspace agent, which spawns a **cloud research Session** (outcome `answer`; **3 a day, 2 at once, 1 per Workspace**); the Session reads logs only through the server-proxied `prodwatch_query`. A strict parser triages the delivery. **Small** (high confidence, one package, no migration, config, secret, dependency or infra file): a **fix Session prepares a PR automatically, which is never merged** (the card reads "Fix ready: review / merge"; the merge is the user's click). **Deep or needs-user:** an issue through the server's own `gh`, in the Workspace's own repo only, **automatically only on a private repo, with a redacted excerpt**; a public repo gets the "Open issue only" button. **Start work** is the user's click on a triaged anomaly or on one whose issue is open, and is allowed in Detect-only.
- **Supervisor** reads only: `list_data_sources`, `list_anomalies`, a context line and a digest.
- **Redaction.** `redact()` has no rule for email addresses or IP addresses and is deliberately unchanged (other features' output stays). `redactPersonal` = `redact()` + `stripPersonal` (emails, IPv4, IPv6) is used at every Prod watch boundary: anomaly evidence and summary, both briefs, cards, the issue body, `prodwatch_query` and audit details. The issue's final scan refuses a body that still holds a secret, an email or an IP address. **Redacted logs may go to the model; secrets never do.**
- **Audit.** One row per connect, decline, undecline, disconnect, auto-spawned research Session, fix Session, issue and Start work, with ids and short facts only.
- **Proof.** `security.test.ts` drives fake secrets through every stage and greps everything; `static.test.ts` greps the source for `.env` reads and merge / deploy / revert calls and pins `http/guard.ts` to `origin/main`; `npm run qa:prodwatch` is the end-to-end run over a real HTTP server (screenshots in `docs/media/prodwatch-t19/`).

## Consequences

- Scanning is cheap and predictable: caps and backoff bound it, and a failing source goes to `error` quietly.
- The anomaly pipeline reuses the Workspace agent, Needs-you cards and Outcomes rather than adding a new agent.
- The first 24 h after connecting a source is baseline learning, so a new connection is quiet.
- Detect-only by default means installing Shephrd never spawns paid Sessions on its own.
