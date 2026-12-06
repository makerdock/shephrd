import Foundation

/// Prod watch's wire models (`packages/shared/src/prodwatch.ts`, docs/adr/0007-prod-watch.md). Foundation only:
/// compiled into the phone too (`mobile/project.yml`). No secret is ever in these types. The opaque `cursor` and
/// `baseline` of a source are the server's own and are not mirrored.

enum DataSourceKind: String, LenientEnum {
    case vercel, posthog, sentry, datadog, betterstack, axiom, supabase
    case firebaseCrashlytics = "firebase-crashlytics"
    case appstore, cloudflare
    case shephrdJournal = "shephrd-journal"
    case unknown
    static let unknownCase = DataSourceKind.unknown
}

enum DataSourceStatus: String, LenientEnum {
    case detected, connected, declined, error, unknown
    static let unknownCase = DataSourceStatus.unknown
}

/// How a connected source is read: `composio`, `secret` (a key in Keys & secrets) or `local`. `ref` is a toolkit slug or secret id, never a value.
struct DataSourceConnection: Codable, Hashable, Sendable {
    var via: String
    var ref: String?
}

struct DataSource: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var kind: DataSourceKind
    var status: DataSourceStatus
    /// Why the detector thinks it is used, e.g. "package.json: @sentry/nextjs".
    var evidence: [String]
    var connection: DataSourceConnection?
    var cadenceMs: Double
    var lastScanAt: Double?
    var error: String?
    var createdAt: Double
}

enum AnomalyState: String, LenientEnum {
    case open, researching, triaged
    case fixReady = "fix-ready"
    case issueOpened = "issue-opened"
    case dismissed, resolved, muted, unknown
    static let unknownCase = AnomalyState.unknown

    /// Still worth a look: not dismissed, resolved or muted (the phone's anomaly list shows these).
    var isActive: Bool {
        switch self {
        case .open, .researching, .triaged, .fixReady, .issueOpened, .unknown: return true
        case .dismissed, .resolved, .muted: return false
        }
    }
}

enum AnomalyKind: String, LenientEnum {
    case newErrorGroup = "new-error-group"
    case errorSpike = "error-spike"
    case crashFreeDrop = "crash-free-drop"
    case latencyRegression = "latency-regression"
    case failedDeploy = "failed-deploy"
    case volumeDrop = "volume-drop"
    case unknown
    static let unknownCase = AnomalyKind.unknown
}

enum AnomalySeverity: String, LenientEnum {
    case low, medium, high, unknown
    static let unknownCase = AnomalySeverity.unknown
}

struct Anomaly: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var workspaceId: String
    var sourceId: String
    var fingerprint: String
    var kind: AnomalyKind
    var severity: AnomalySeverity
    var firstSeen: Double
    var lastSeen: Double
    var count: Int
    var state: AnomalyState
    var cooldownUntil: Double?
    var requestId: String?
    var prUrl: String?
    var issueUrl: String?
    var cardId: String?
    var summary: String
    /// Redacted, length-capped excerpts: untrusted data.
    var evidenceRedacted: [String]
}

enum ProdWatchMode: String, LenientEnum {
    case off, detectOnly = "detect-only", on, unknown
    static let unknownCase = ProdWatchMode.unknown
}

struct ProdWatchCaps: Codable, Hashable, Sendable {
    var researchPerDay: Int
    var cardsPerWorkspacePerDay: Int
    var sourceCallsPerDay: Int
}

struct ProdWatchSettings: Codable, Hashable, Sendable {
    var mode: ProdWatchMode
    var caps: ProdWatchCaps

    /// `PRODWATCH_DEFAULT_SETTINGS`.
    static let defaults = ProdWatchSettings(
        mode: .detectOnly, caps: ProdWatchCaps(researchPerDay: 3, cardsPerWorkspacePerDay: 3, sourceCallsPerDay: 500))
}

/// `PUT /prodwatch/settings` (T2): a PATCH, so each field is sent only when set.
struct ProdWatchSettingsUpdate: Encodable, Sendable {
    var mode: ProdWatchMode?
    var caps: ProdWatchCaps?
}

struct ProdWatchBudget: Codable, Hashable, Sendable {
    var day: String
    var researchSessions: Int
    var sourceCalls: Int
    var cards: Int
}

struct ProdWatchState: Codable, Hashable, Sendable {
    var budget: ProdWatchBudget
    var sources: [DataSource]
    var anomalies: [Anomaly]
    var lastTickAt: Double?
}

/// `GET /prodwatch`.
struct ProdWatchResponse: Codable, Hashable, Sendable {
    var state: ProdWatchState
    var settings: ProdWatchSettings
}

/// SSE `prodwatch`. Not yet a `ServerEvent` case (it decodes as `.unknown` until the UI tickets handle it); decode it with this.
struct ProdWatchEvent: Codable, Hashable, Sendable {
    var type: String
    var state: ProdWatchState
}

/// `POST /datasources/:id/connect`. Names only: never a key. `link` is Composio's sign-in page; `secretRequests` are the
/// open `request_secret` cards (their secure paste field is the only place a key is typed).
struct ConnectResult: Codable, Hashable, Sendable {
    struct SecretRequestRef: Codable, Hashable, Sendable {
        var id: String
        var name: String
    }
    var source: DataSource
    var connected: Bool
    var link: String?
    var secretRequests: [SecretRequestRef]?
}
