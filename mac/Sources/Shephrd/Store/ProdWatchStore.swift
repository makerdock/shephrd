import Foundation
import Observation

// Prod watch on the Mac (docs/adr/0007-prod-watch.md): Settings → Prod watch and a "Prod watch" section on each Workspace
// page. The wire models are `Models/ProdWatch.swift`; the SSE `prodwatch` event is `AppStore.prodWatchState` once T2's
// ServerEvent case is on the branch. Until the later tickets' routes exist the Rescan and Allow-again buttons stay disabled
// (`ProdWatchActions.available`); `APIClient` already has their calls so they only need that flag turned on.

extension APIClient {
    /// `GET /prodwatch`: the sources, open anomalies, today's budget and the settings.
    func prodWatch() async throws -> ProdWatchResponse { try await send(ProdWatchResponse.self, "GET", "prodwatch") }

    /// `PUT /prodwatch/settings` (Mac only): a patch of the mode and caps; answers the whole stored settings.
    func setProdWatchSettings(_ update: ProdWatchSettingsUpdate) async throws -> ProdWatchSettings {
        try await send(ProdWatchSettings.self, "PUT", "prodwatch/settings", body: update)
    }

    /// `POST /workspaces/:id/datasources/rescan` (a later ticket's route): look for sources in the repo again.
    func rescanDataSources(workspaceId: String) async throws -> [DataSource] {
        try await send([DataSource].self, "POST", "workspaces/\(workspaceId)/datasources/rescan", body: EmptyBody())
    }

    /// `POST /datasources/:id/undecline` (a later ticket's route; the plan names only `decline`): put a declined source back to detected.
    func undeclineDataSource(id: String) async throws -> DataSource {
        try await send(DataSource.self, "POST", "datasources/\(id)/undecline", body: EmptyBody())
    }
}

private struct EmptyBody: Encodable {}

/// Which of the pane's actions have a server route yet. Rescan and un-decline come with the connect cards (T6).
enum ProdWatchActions {
    static let available = false
    static let note = "Rescan and Allow again come with connect cards."
}

/// What the Settings pane and the Workspace section show: one `GET /prodwatch` read.
@MainActor @Observable
final class ProdWatchModel {
    var response: ProdWatchResponse?
    var error: String?

    init(_ response: ProdWatchResponse? = nil) { self.response = response }

    func load(_ store: AppStore) async {
        if store.demo { response = ProdWatchFixtures.detectOnly(); return }
        do {
            response = try await store.api.prodWatch()
            error = nil
        } catch {
            // An older server has no Prod watch (404): say so rather than showing an empty list.
            self.error = error.localizedDescription
        }
    }

    func sources(in workspaceId: String) -> [DataSource] {
        (response?.state.sources ?? []).filter { $0.workspaceId == workspaceId }.sorted { ($0.kind.rawValue, $0.id) < ($1.kind.rawValue, $1.id) }
    }

    /// Open first by recency, newest `lastSeen` first.
    func anomalies(in workspaceId: String) -> [Anomaly] {
        (response?.state.anomalies ?? []).filter { $0.workspaceId == workspaceId }.sorted { $0.lastSeen > $1.lastSeen }
    }
}

extension DataSourceKind {
    var title: String {
        switch self {
        case .vercel: return "Vercel"
        case .posthog: return "PostHog"
        case .sentry: return "Sentry"
        case .datadog: return "Datadog"
        case .betterstack: return "Better Stack"
        case .axiom: return "Axiom"
        case .supabase: return "Supabase"
        case .firebaseCrashlytics: return "Crashlytics"
        case .appstore: return "App Store Connect"
        case .cloudflare: return "Cloudflare"
        case .shephrdJournal: return "Shephrd journal"
        case .unknown: return "Other"
        }
    }
}

extension DataSourceStatus {
    var title: String {
        switch self {
        case .detected: return "detected"
        case .connected: return "connected"
        case .declined: return "declined"
        case .error: return "error"
        case .unknown: return "unknown"
        }
    }
}

extension AnomalyState {
    var title: String {
        switch self {
        case .open: return "open"
        case .researching: return "researching"
        case .triaged: return "triaged"
        case .fixReady: return "fix ready"
        case .issueOpened: return "issue opened"
        case .dismissed: return "dismissed"
        case .resolved: return "resolved"
        case .muted: return "muted"
        case .unknown: return "unknown"
        }
    }
}

extension AnomalyKind {
    var title: String {
        switch self {
        case .newErrorGroup: return "New error"
        case .errorSpike: return "Error spike"
        case .crashFreeDrop: return "Crash-free drop"
        case .latencyRegression: return "Slower"
        case .failedDeploy: return "Failed deploy"
        case .volumeDrop: return "Volume drop"
        case .unknown: return "Anomaly"
        }
    }
}

extension ProdWatchMode {
    var title: String {
        switch self {
        case .off: return "Off"
        case .detectOnly: return "Detect-only"
        case .on: return "On"
        case .unknown: return "Unknown"
        }
    }

    var note: String {
        switch self {
        case .off: return "Nothing scans."
        case .detectOnly: return "Finds a Workspace's data sources and offers to connect them. No anomaly cards and no research Sessions."
        case .on: return "Scans connected sources, cards anomalies and researches them in cloud Sessions. Nothing is ever merged or deployed for you."
        case .unknown: return ""
        }
    }
}

/// Fixtures for `--demo` and the `--render-prodwatch-*` flags (demo Workspace ids `wA`, `wB`, `wC`). Times are relative to `now`.
enum ProdWatchFixtures {
    static let hour = 3_600_000.0

    static func source(_ id: String, _ ws: String, _ kind: DataSourceKind, _ status: DataSourceStatus, evidence: [String],
                       connection: DataSourceConnection? = nil, error: String? = nil, scanned: Double? = nil, now: Double) -> DataSource {
        DataSource(id: id, workspaceId: ws, kind: kind, status: status, evidence: evidence, connection: connection, cadenceMs: 600_000,
                   lastScanAt: scanned.map { now - $0 }, error: error, createdAt: now - 48 * hour)
    }

    static func anomaly(_ id: String, _ ws: String, _ kind: AnomalyKind, _ severity: AnomalySeverity, _ state: AnomalyState, count: Int,
                        first: Double, last: Double, summary: String, pr: String? = nil, issue: String? = nil, now: Double) -> Anomaly {
        Anomaly(id: id, workspaceId: ws, sourceId: "s-\(ws)-sentry", fingerprint: "fp-\(id)", kind: kind, severity: severity, firstSeen: now - first,
                lastSeen: now - last, count: count, state: state, cooldownUntil: nil, requestId: nil, prUrl: pr, issueUrl: issue, cardId: nil,
                summary: summary, evidenceRedacted: [])
    }

    private static func state(_ sources: [DataSource], _ anomalies: [Anomaly], now: Double) -> ProdWatchState {
        ProdWatchState(budget: ProdWatchBudget(day: "2026-12-05", researchSessions: anomalies.isEmpty ? 0 : 2, sourceCalls: 120, cards: anomalies.isEmpty ? 0 : 3),
                       sources: sources, anomalies: anomalies, lastTickAt: now - 30_000)
    }

    /// Detect-only (the default) with a connected, a declined, an errored and two merely detected sources.
    static func detectOnly(now: Double = Date().timeIntervalSince1970 * 1000) -> ProdWatchResponse {
        let sources = [
            source("s-wA-sentry", "wA", .sentry, .connected, evidence: ["package.json: @sentry/nextjs"], connection: DataSourceConnection(via: "composio", ref: "sentry"), scanned: 240_000, now: now),
            source("s-wA-vercel", "wA", .vercel, .declined, evidence: ["vercel.json"], now: now),
            source("s-wA-posthog", "wA", .posthog, .error, evidence: ["package.json: posthog-js", ".env.example: POSTHOG_KEY"],
                   connection: DataSourceConnection(via: "secret", ref: "posthog-api-key"), error: "401 from PostHog: the personal API key was rejected", scanned: 900_000, now: now),
            source("s-wA-supabase", "wA", .supabase, .detected, evidence: ["supabase/config.toml"], now: now),
            source("s-wC-cloudflare", "wC", .cloudflare, .detected, evidence: ["wrangler.toml"], now: now),
        ]
        return ProdWatchResponse(state: state(sources, [], now: now), settings: .defaults)
    }

    /// Nothing detected anywhere.
    static func empty(now: Double = Date().timeIntervalSince1970 * 1000) -> ProdWatchResponse {
        ProdWatchResponse(state: state([], [], now: now), settings: .defaults)
    }

    /// Prod watch on, with one anomaly in each state the list shows.
    static func withAnomalies(now: Double = Date().timeIntervalSince1970 * 1000) -> ProdWatchResponse {
        var r = detectOnly(now: now)
        r.settings = ProdWatchSettings(mode: .on, caps: ProdWatchCaps(researchPerDay: 3, cardsPerWorkspacePerDay: 3, sourceCallsPerDay: 500))
        let anomalies = [
            anomaly("a1", "wA", .errorSpike, .high, .open, count: 214, first: 1.5 * hour, last: 0.1 * hour, summary: "TypeError: Cannot read properties of undefined (reading 'plan') in /api/checkout", now: now),
            anomaly("a2", "wA", .newErrorGroup, .medium, .researching, count: 12, first: 3 * hour, last: 0.5 * hour, summary: "PrismaClientKnownRequestError P2002 on Subscription.upsert", now: now),
            anomaly("a3", "wA", .latencyRegression, .medium, .fixReady, count: 40, first: 20 * hour, last: 2 * hour, summary: "p95 of GET /api/projects 1.9 s, was 480 ms", pr: "https://github.com/acme/capacitr-app/pull/812", now: now),
            anomaly("a4", "wA", .failedDeploy, .high, .issueOpened, count: 1, first: 30 * hour, last: 30 * hour, summary: "Vercel deploy failed: build exceeded memory limit", issue: "https://github.com/acme/capacitr-app/issues/430", now: now),
        ]
        r.state = state(r.state.sources, anomalies, now: now)
        return r
    }
}
