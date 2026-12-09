import SwiftUI

/// A Workspace's Prod watch data sources on the Todo page, as a folded group like "Scheduled": a status chip per source
/// (detected, connected, declined, error), from the SSE `prodwatch` event (`MobileStore.prodWatchState`). Read-only and it
/// calls no route at all: `GET /prodwatch` and the datasources routes are Mac only (404 on the phone, `lan/lan.test.ts`),
/// so connecting, declining and keys stay on the Mac. The connect cards themselves are ordinary Needs-you cards that this
/// phone already answers (Connect / Not this one). Above the sources, the Workspace's open anomalies (`AnomalyRow`): state,
/// severity, count, summary, first/last seen and the PR / issue link, read off the same event. No write here: Start work,
/// Open issue only, Mute and Dismiss are the anomaly's own Needs-you card. Nil state, or neither a source nor an open
/// anomaly in this Workspace, shows nothing.
struct ProdWatchSection: View {
    let workspaceId: String
    @Environment(MobileStore.self) private var store
    @State private var open: Bool

    /// `startOpen`: only `-prodWatchFixture` passes it, so the folded group can be drawn open.
    init(workspaceId: String, startOpen: Bool = false) {
        self.workspaceId = workspaceId
        _open = State(initialValue: startOpen)
    }

    var body: some View {
        let sources = (store.prodWatchState?.sources ?? []).filter { $0.workspaceId == workspaceId }
            .sorted { ($0.kind.rawValue, $0.id) < ($1.kind.rawValue, $1.id) }
        let anomalies = (store.prodWatchState?.anomalies ?? []).filter { $0.workspaceId == workspaceId && $0.state.isActive }
            .sorted { $0.lastSeen > $1.lastSeen }
        if !sources.isEmpty || !anomalies.isEmpty {
            VStack(spacing: 0) {
                Button {
                    withAnimation(Motion.standard) { open.toggle() }
                } label: {
                    HStack(spacing: 12) {
                        // Aqua: a section's glyph is muted ink; colour is for status.
                        Image(systemName: "waveform.path.ecg").foregroundStyle(Theme.text2)
                        Text("Prod watch").font(Theme.text(.callout, .medium)).foregroundStyle(Theme.text)
                        Text(anomalies.isEmpty ? "\(sources.count)" : "\(anomalies.count) open")
                            .font(Theme.text(.callout)).foregroundStyle(anomalies.isEmpty ? Theme.text3 : Theme.destructive)
                            .contentTransition(.numericText())
                        Spacer()
                        Image(systemName: "chevron.down").font(Theme.font(13, .semibold)).foregroundStyle(Theme.text3)
                            .rotationEffect(.degrees(open ? 180 : 0))
                    }
                    .padding(.horizontal, 16).frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ProdWatchSubhead(text: "Anomalies")
                    if anomalies.isEmpty {
                        Text("No open anomalies.").font(Theme.text(.subheadline)).foregroundStyle(Theme.text3)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 9)
                    }
                    ForEach(anomalies) { a in
                        Divider().overlay(Theme.line).padding(.leading, 16)
                        AnomalyRow(anomaly: a, source: store.prodWatchState?.sources.first { $0.id == a.sourceId })
                            .motionTransition(Motion.item)
                    }
                    if !sources.isEmpty { ProdWatchSubhead(text: "Sources") }
                    ForEach(sources) { s in
                        Divider().overlay(Theme.line).padding(.leading, 44)
                        ProdWatchSourceRow(source: s).motionTransition(Motion.item)
                    }
                    Text("Connecting a source is done on the Mac.").font(Theme.text(.caption)).foregroundStyle(Theme.text3)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 9)
                }
            }
            .card(radius: Theme.Radius.card)
            // An anomaly opens or resolves, a source connects (SSE): rows enter and leave through `Motion`.
            .motion(value: anomalies.map(\.id))
            .motion(value: sources.map(\.id))
            .motionTransition(Motion.item)
        }
    }
}

private struct ProdWatchSubhead: View {
    let text: String

    var body: some View {
        // Aqua: a sentence-case label (it was uppercase).
        Text(text).font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.text2)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 2)
            .accessibilityAddTraits(.isHeader)
    }
}

extension AnomalyState {
    var prodWatchLabel: String {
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

    var prodWatchColor: Color {
        switch self {
        case .open: return Theme.destructive
        case .researching, .triaged: return Theme.accent
        case .fixReady: return Theme.done
        case .issueOpened: return Theme.working
        case .dismissed, .resolved, .muted, .unknown: return Theme.text3
        }
    }
}

extension AnomalySeverity {
    var prodWatchColor: Color {
        switch self {
        case .high: return Theme.destructive
        case .medium: return Theme.accent
        case .low, .unknown: return Theme.text3
        }
    }
}

/// One open anomaly, read-only. The summary is the server's own line (redacted); the evidence excerpts are untrusted
/// and not shown here.
private struct AnomalyRow: View {
    let anomaly: Anomaly
    let source: DataSource?

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(anomaly.state.prodWatchLabel).font(Theme.text(.caption, .semibold)).foregroundStyle(anomaly.state.prodWatchColor)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(anomaly.state.prodWatchColor.opacity(0.14), in: Capsule())
                if anomaly.severity != .unknown {
                    Text(anomaly.severity.rawValue).font(Theme.text(.caption, .medium)).foregroundStyle(anomaly.severity.prodWatchColor)
                }
                Spacer(minLength: 6)
                Text("\(anomaly.count)×").font(Theme.text(.caption, .medium)).foregroundStyle(Theme.text2).monospacedDigit()
            }
            Text(anomaly.summary).font(Theme.text(.subheadline)).foregroundStyle(Theme.text)
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            Text(meta).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            if let url = link {
                Link(destination: url) {
                    Label(anomaly.state == .fixReady ? "Open the pull request" : "Open the issue",
                          systemImage: anomaly.state == .fixReady ? "arrow.triangle.pull" : "arrow.up.right")
                        .font(Theme.text(.caption, .semibold))
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// "Sentry · first seen 2 hr ago · last seen 5 min ago".
    private var meta: String {
        let first = Date(timeIntervalSince1970: anomaly.firstSeen / 1000), last = Date(timeIntervalSince1970: anomaly.lastSeen / 1000)
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        let now = Date()
        return [source?.kind.prodWatchTitle, "first seen \(f.localizedString(for: first, relativeTo: now))",
                "last seen \(f.localizedString(for: last, relativeTo: now))"].compactMap { $0 }.joined(separator: " · ")
    }

    /// The PR once a fix is ready, the issue once one is opened; only an https link.
    private var link: URL? {
        let raw = anomaly.state == .fixReady ? anomaly.prUrl : anomaly.state == .issueOpened ? anomaly.issueUrl : nil
        guard let raw, let url = URL(string: raw), url.scheme == "https" else { return nil }
        return url
    }
}

private struct ProdWatchSourceRow: View {
    let source: DataSource

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Circle().fill(color).frame(width: 8, height: 8).frame(width: 14)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.text(.subheadline, .medium)).foregroundStyle(source.status == .declined ? Theme.text3 : Theme.text)
                if let e = source.error {
                    Text(e).font(Theme.text(.caption)).foregroundStyle(Theme.destructive).lineLimit(2)
                }
            }
            Spacer(minLength: 6)
            Text(status).font(Theme.text(.caption, .medium)).foregroundStyle(color)
        }
        .padding(.horizontal, 16).padding(.vertical, 9)
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        switch source.status {
        case .connected: return Theme.done
        case .detected: return Theme.accent
        case .error: return Theme.destructive
        case .declined, .unknown: return Theme.text3
        }
    }

    private var status: String {
        switch source.status {
        case .detected: return "detected"
        case .connected: return "connected"
        case .declined: return "declined"
        case .error: return "error"
        case .unknown: return "unknown"
        }
    }

    private var title: String { source.kind.prodWatchTitle }
}

extension DataSourceKind {
    var prodWatchTitle: String {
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

#if DEBUG
/// `-prodWatchFixture [open|folded]`: the Workspace's Prod watch group (sources and open anomalies) on made-up data, no server.
struct ProdWatchFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let open = !(args.firstIndex(of: "-prodWatchFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } == "folded")
        ScrollView {
            ProdWatchSection(workspaceId: "wA", startOpen: open).padding(16)
        }
        .background(Theme.bg)
        .onAppear { store.seedProdWatch(Self.state()) }
    }

    static func state(now: Double = Date().timeIntervalSince1970 * 1000) -> ProdWatchState {
        let hour = 3_600_000.0
        func source(_ id: String, _ kind: DataSourceKind, _ status: DataSourceStatus, _ evidence: String, via: String? = nil, error: String? = nil) -> DataSource {
            DataSource(id: id, workspaceId: "wA", kind: kind, status: status, evidence: [evidence],
                       connection: via.map { DataSourceConnection(via: $0, ref: nil) }, cadenceMs: 600_000,
                       lastScanAt: status == .connected ? now - 240_000 : nil, error: error, createdAt: now - 48 * hour)
        }
        func anomaly(_ id: String, _ kind: AnomalyKind, _ severity: AnomalySeverity, _ state: AnomalyState, count: Int, first: Double, last: Double,
                     summary: String, pr: String? = nil, issue: String? = nil) -> Anomaly {
            Anomaly(id: id, workspaceId: "wA", sourceId: "s-sentry", fingerprint: "fp-\(id)", kind: kind, severity: severity, firstSeen: now - first * hour,
                    lastSeen: now - last * hour, count: count, state: state, cooldownUntil: nil, requestId: nil, prUrl: pr, issueUrl: issue, cardId: nil,
                    summary: summary, evidenceRedacted: [])
        }
        return ProdWatchState(
            budget: ProdWatchBudget(day: "2026-12-05", researchSessions: 2, sourceCalls: 120, cards: 3),
            sources: [
                source("s-sentry", .sentry, .connected, "package.json: @sentry/nextjs", via: "composio"),
                source("s-vercel", .vercel, .declined, "vercel.json"),
                source("s-posthog", .posthog, .error, "package.json: posthog-js", via: "secret", error: "401 from PostHog: the personal API key was rejected"),
                source("s-supabase", .supabase, .detected, "supabase/config.toml"),
            ],
            anomalies: [
                anomaly("a1", .errorSpike, .high, .open, count: 214, first: 1.5, last: 0.1, summary: "TypeError: Cannot read properties of undefined (reading 'plan') in /api/checkout"),
                anomaly("a3", .latencyRegression, .medium, .fixReady, count: 40, first: 20, last: 2, summary: "p95 of GET /api/projects 1.9 s, was 480 ms", pr: "https://github.com/acme/capacitr-app/pull/812"),
                anomaly("a4", .failedDeploy, .high, .issueOpened, count: 1, first: 30, last: 30, summary: "Vercel deploy failed: build exceeded memory limit", issue: "https://github.com/acme/capacitr-app/issues/430"),
            ],
            lastTickAt: now - 30_000)
    }
}
#endif
