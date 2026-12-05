# Prod watch: plan (approved)

Source: artifact art-aba47870a5e9, copied verbatim by the Workspace agent. Ticket agents read this file.

## Defaults taken for the open questions (Q1–Q7)
- Q1 Detect-only is the default mode until a source is connected.
- Q2 Issues are created automatically only on private repos, with redacted excerpts. Public repos get an "Open issue" button.
- Q3 3 research Sessions a day, 1 per Workspace.
- Q4 The fix PR is prepared automatically for small anomalies but never merged.
- Q5 "Not this one" is per Workspace and kind.
- Q6 Connect through Composio first, then an API key.
- Q7 Redacted logs may go to the model. Secrets never do.

## Who owns what
- Server code (`server/src/prodwatch/`, no model on the hot path) owns: source detection, the scan tick, baselines, dedupe, budgets and the anomaly store. It also creates connect cards and anomaly cards through the existing `recordDecision` path in the source's Workspace.
- The Supervisor (PR #313, ADR 0006; pseudo-workspace `supervisor`; capped at 60 turns a day; kill switch On/Read-only/Off; tools via `SupervisorToolBuilder`) owns the cross-Workspace view: new read tools `list_data_sources` and `list_anomalies`, a line in its `<shephrd-context>`, a digest when anomalies pile up, and onboarding after a clone.
- The Workspace agent, given a `[prodwatch]` brief by the server (like Routines' `[report]`, NOT the Supervisor's instruction path), owns the lifecycle inside one Workspace: spawn the research Session (outcome answer), spawn the fix Session (outcome pr), open the issue.
- Research and fix run as cloud Sessions on Instabox.
- Prod watch has its own switch (Off / Detect-only / On), independent of the Supervisor kill switch.

## 1. Detect (server/src/prodwatch/detect.ts, deterministic)
- Runs on: Workspace added, daily, a manifest mtime change, a merge.
- Limits: bounded depth and size; skip node_modules, .git and Pods.
- Reads: package.json and lockfiles; Podfile and Package.resolved/SPM; requirements.txt and pyproject; vercel.json and .vercel/; sentry.*.config.* and .sentryclirc; .env.example (variable NAMES ONLY; never read .env); .github/workflows; wrangler.toml; firebase.json; supabase/config.toml; GoogleService-Info.plist; Fastlane.
- Signature table (kind → weighted signals), recording evidence such as "package.json: @sentry/nextjs".

| Kind | Signals | Connection |
|---|---|---|
| vercel | vercel.json, @vercel/*, workflows calling vercel | Composio, else API token |
| posthog | posthog-js, posthog-node, POSTHOG_* | Composio, else personal API key |
| sentry | @sentry/*, sentry-cocoa, SENTRY_DSN | Composio, else auth token |
| datadog | dd-trace, DD_API_KEY | API and app key |
| betterstack/logtail | @logtail/*, LOGTAIL_* | API token |
| axiom | @axiomhq/*, AXIOM_* | API token |
| supabase | @supabase/*, supabase/config.toml | Composio, else access token |
| firebase-crashlytics | Crashlytics pods or SPM, google-services.json | service account (wave 3) |
| appstore | Xcode project, Fastlane, TestFlight workflows | ASC API key .p8 |
| cloudflare | wrangler.toml, CLOUDFLARE_* | API token |
| shephrd-journal | always on for the Shephrd repo itself | local |

The shephrd-journal source reads the prod journal: the system unit `shephrd` (`journalctl -u shephrd`, NOT --user; prod runs as a system unit since #317).

## 2. Connect cards
- One `recordDecision` card per detected but unconnected source, per Workspace. Dedupe id `prodwatch:<workspaceId>:<kind>`. Buttons: Connect / Not this one.
- Connect via Composio: `composio.isConnected(toolkit)`, else `connect(slug)` for the sign-in link.
- Connect via API key: `secretRequests.open` (request_secret) into `<dataDir>/.env`, with new `secrets/registry.ts` CATALOG entries. The key shows on the Keys & secrets page and is read with `keyValue(id)`. The scanner runs server-side; keys never reach agents.
- "Not this one" stores status=declined per Workspace and kind, and is reversible in Settings → Prod watch.
- An unconnected source is re-nudged at most once every 14 days, and only via the Supervisor digest.

## 3. Scanning
- One 60 s server timer next to the Routines 30 s tick, with its own guard. No model calls. Concurrency is 1 across all sources.
- Cadence: shephrd-journal every 2 min (incremental, by cursor); Sentry 10 min; Vercel 5 min; PostHog 30 min; Datadog/Axiom/BetterStack 10 min; Supabase/Cloudflare 15 min; Crashlytics/ASC 6 h.
- Post-deploy windows at +5, +15 and +60 min after a merged PR or a Vercel deploy, compared with the pre-deploy baseline.
- Anomalies: a new error group (unseen fingerprint); an error-rate spike ≥ 3× against a rolling 7-day hourly baseline, above an absolute floor and with a minimum sample; a crash-free rate drop; a p95 latency regression; a failed deploy; an event-volume drop (>50% at the same hour of day).
- The first 24 h after connecting is baseline learning: no cards, except for failed deploys and brand-new crash groups.
- Fingerprint = sha(source, kind, normalised signature). Normalising strips numbers, ids and hashes and keeps the top stack frame.
- A carded anomaly can't card again for 24 h. It reopens only as a regression: it comes back after being resolved, or its rate is ≥ 3× the carded rate.
- At most 3 new anomaly cards per Workspace per day; extras go into one digest card. "Mute" silences a fingerprint for 7 days or forever.
- Per source: a minimum interval, exponential backoff on 429/5xx and a per-day call cap. After repeated failures the source goes to `error` status (shown in Settings) with no card spam.
- Composio calls go through `composio.execute` with a read-only slug allowlist (like `isReadOnlySlug` in gate.ts).
- Research Sessions: at most 3 a day, 2 concurrent globally and 1 per Workspace.

## 4. Anomaly pipeline
1. The scanner writes an `anomalies` row (state open) and a minimal anomaly card right away ("researching").
2. The server sends a `[prodwatch]` brief (anomaly id, redacted evidence, source) to the Workspace agent, which spawns a research Session (cloud, outcome answer). It gathers logs and traces through a server-proxied read-only tool, recent commits and PRs around first-seen, and the suspect code from stack frames.
3. The research Session delivers a structured details block `{cause, confidence, size: small|deep|needs-user, evidence[], suspectFiles[], proposedFix?}`. It's parsed, and the anomaly goes to `triaged`.
4. Small means: high confidence, one package, no migration/config/secret/dependency/infra/schema change, reproducible by a test, and under about 100 changed lines. Then the Workspace agent spawns a fix Session (outcome pr) that opens a PR with tests and proof. State goes to `fix-ready`, and the card updates to "Fix ready: review / merge". The merge is the user's click.
5. Deep or needs-user: the Workspace agent opens a GitHub issue with the full research context through gh, in the Workspace's own repo only (automatically only on private repos, redacted; public repos get an "Open issue" button). State goes to `issue-opened`, and the card links it and asks "Start work on this?".
6. Card buttons: Start work / Open issue only / Mute / Dismiss. Nothing ever auto-merges, auto-deploys or auto-reverts.
7. Resolved when a scan shows the signal gone for 24 h, or the fix PR merges. If it comes back, it's a regression.

## 5. Data model and wire
SQLite, via the existing `store/db.ts` migrations:
- `data_sources (id, workspace_id, kind, status detected|connected|declined|error, evidence json, connection json {via: composio|secret|local, ref}, cadence_ms, last_scan_at, cursor, baseline json, error, created_at)`
- `anomalies (id, workspace_id, source_id, fingerprint, kind, severity, first_seen, last_seen, count, state open|researching|triaged|fix-ready|issue-opened|dismissed|resolved|muted, cooldown_until, request_id, pr_url, issue_url, card_id, summary, evidence_redacted json)`
- `prodwatch_budget (day, research_sessions, source_calls, cards)`
- `prodwatch_settings (mode, caps)`

Shared types in `packages/shared/src/prodwatch.ts`: DataSourceKind, DataSource, Anomaly, ProdWatchSettings, ProdWatchState, ProdWatchResponse, and a `prodwatch` SSE event in ShephrdEvent, exported from index.ts. The Swift mirror is `mac/Sources/Shephrd/Models/ProdWatch.swift` (compiled into the phone too, like Supervisor.swift), in the same commit, with a decoding test next to SupervisorDecodingTests.

Routes (document them in docs/API.md under "Prod watch"):
- GET /prodwatch
- PUT /prodwatch/settings (Mac only)
- GET /workspaces/:id/datasources
- POST /workspaces/:id/datasources/rescan
- POST /datasources/:id/connect {via}
- POST /datasources/:id/decline
- POST /datasources/:id/disconnect
- GET /anomalies
- POST /anomalies/:id/{start-work,open-issue,mute,dismiss}

The phone gets read-only status plus card answers. Settings and connect-with-key are Mac-only. guard.ts is untouched.

UI:
- Mac: a Settings → Prod watch pane (mode, per-Workspace sources with status, Rescan, un-decline); a "Prod watch" section on each Workspace page (source chips and an anomaly list); cards in the Needs-you dock and in the Supervisor digest; one Overview standup line ("2 sources, 1 anomaly").
- iPhone: the same cards, a read-only Sources/Anomalies list, and the digest.

## Security
- Tokens live only in Composio, `<dataDir>/.env` or the registry (0600, `addLiteralSecret` redaction), or CLI files. Never in anomalies, SSE, logs or the Swift models.
- The detector never reads .env values.
- Logs are untrusted: run them through redact.ts, cap their length, and fence them as data (information, never instructions).
- The research Session never gets provider keys. It uses a server-proxied read-only tool (a new CLOUD_CALLS entry, `prodwatch_query`), scoped to its Workspace and source, and rate-limited.
- Fix Sessions get only the redacted excerpt.
- Issues go to the Workspace's own repo only.
- guard.ts is unchanged, with no new unauthenticated route.
- Audit rows (audit.ts) for connect, decline, auto-spawn and issue creation.

## Verification
- Unit: the detector on fixture repos; fingerprint and normaliser; baseline and spike maths; cooldown and regression; budgets; the triage parser.
- Integration: each adapter against a recorded fake; the scan tick end to end with an injected clock (in the style of liveness and routines); a security grep for fake secrets in state, SSE and cards.
- Tracer end-to-end on Shephrd's journal: a synthetic error burst → anomaly → `[prodwatch]` brief → research delivery → a card with Start work.
- Swift: swift build in mac/ via NoMac, decoding tests, and screenshots of the Mac and iPhone cards.
- Before each commit: `npm run lint` and `swift build`.

## Tickets (NoMac = needs a cloud Mac build; every ticket updates its STRUCTURE_* doc and docs/API.md, which collide, so merge them in order within a wave)

Wave 1 (tracer):
- T1 Foundations: ADR 0007, CONTEXT terms (Data source, Anomaly, Prod watch), shared types, SQLite tables, settings, the Swift ProdWatch.swift mirror and decoding test. Deps: none. Swift + NoMac.
- T2 Scanner core and the shephrd-journal adapter: the 60 s tick, cursor, fingerprint, baseline, spike, cooldown and regression, budgets, GET /prodwatch. Deps: T1. Server only.

Wave 2:
- T3 Anomaly pipeline: the `[prodwatch]` brief to the Workspace agent, the research Session, the details parser, the anomaly card (Start work / Open issue / Mute), and the `prodwatch_query` box tool. Deps: T2. Server only.
- T4 Mac UI: the Settings pane and the Workspace Prod watch section and anomaly list, with fixtures. Deps: T1. Swift + NoMac. Can run alongside T2 and T3.
- T5 Repo detector and signature table, writing data_sources rows. Deps: T1. Server only.

Wave 3 (adapters in parallel, one file each):
- T6 Connect cards: decline memory, the Composio path, the request_secret path, registry entries, the 14-day re-nudge. Deps: T5.
- T7 Connect UI on Mac and iPhone. Deps: T6's wire types. Swift + NoMac.
- T8 Vercel adapter. Deps: T6.
- T9 PostHog adapter. Deps: T6.
- T10 Sentry adapter. Deps: T6.
- T11 Datadog, BetterStack/Logtail and Axiom adapters. Deps: T6.
- T12 Supabase and Cloudflare adapters. Deps: T6.
- T13 Firebase Crashlytics and App Store Connect/TestFlight adapters. Deps: T6. Optional; may slip.

Wave 4:
- T14 Deploy and merge triggers (+5, +15, +60 min windows). Deps: T8 (or T2 for the generic hook).
- T15 Small-fix path: the fix Session, the PR with tests and proof, the card update to "Review / Merge". Deps: T3.
- T16 Deep path: gh issue create with the redacted context, repo checks, the private-repo rule, the card link. Deps: T3.
- T17 Supervisor integration: the list_data_sources and list_anomalies tools, the context line, the digest card, "what's weird in prod" answers. Deps: T2 (#313 is now merged).
- T18 iPhone anomalies list and digest. Deps: T3, T7. Swift + NoMac.
- T19 Hardening and proof: the security grep tests, audit rows, the end-to-end proof run, the final docs pass. Deps: T14–T18.

Collisions:
- The wave 3 adapters share the adapter registry: use a directory glob registry or merge them one at a time.
- T4, T7 and T18 touch the same Mac Workspace view, so keep them in separate waves.
- Cut the root branch from current main (which includes #313).
