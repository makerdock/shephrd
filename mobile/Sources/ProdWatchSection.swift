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
    @State private var open = false

    var body: some View {
        let sources = (store.prodWatchState?.sources ?? []).filter { $0.workspaceId == workspaceId }
            .sorted { ($0.kind.rawValue, $0.id) < ($1.kind.rawValue, $1.id) }
        let anomalies = (store.prodWatchState?.anomalies ?? []).filter { $0.workspaceId == workspaceId && $0.state.isActive }
            .sorted { $0.lastSeen > $1.lastSeen }
        if !sources.isEmpty || !anomalies.isEmpty {
            VStack(spacing: 0) {
                Button {
                    withAnimation(.snappy) { open.toggle() }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "waveform.path.ecg").foregroundStyle(Theme.working)
                        Text("Prod watch").font(.callout.weight(.medium)).foregroundStyle(Theme.text)
                        Text(anomalies.isEmpty ? "\(sources.count)" : "\(anomalies.count) open")
                            .font(.callout).foregroundStyle(anomalies.isEmpty ? Theme.text3 : Theme.destructive)
                        Spacer()
                        Image(systemName: "chevron.down").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text3)
                            .rotationEffect(.degrees(open ? 180 : 0))
                    }
                    .padding(.horizontal, 16).frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ProdWatchSubhead(text: "Anomalies")
                    if anomalies.isEmpty {
                        Text("No open anomalies.").font(.subheadline).foregroundStyle(Theme.text3)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 9)
                    }
                    ForEach(anomalies) { a in
                        Divider().overlay(Theme.line).padding(.leading, 16)
                        AnomalyRow(anomaly: a, source: store.prodWatchState?.sources.first { $0.id == a.sourceId })
                    }
                    if !sources.isEmpty { ProdWatchSubhead(text: "Sources") }
                    ForEach(sources) { s in
                        Divider().overlay(Theme.line).padding(.leading, 44)
                        ProdWatchSourceRow(source: s)
                    }
                    Text("Connecting a source is done on the Mac.").font(.caption).foregroundStyle(Theme.text3)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 9)
                }
            }
            .card(radius: Theme.Radius.group)
        }
    }
}

private struct ProdWatchSubhead: View {
    let text: String

    var body: some View {
        Text(text.uppercased()).font(.caption.weight(.semibold)).foregroundStyle(Theme.text3)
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
                Text(anomaly.state.prodWatchLabel).font(.caption.weight(.semibold)).foregroundStyle(anomaly.state.prodWatchColor)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(anomaly.state.prodWatchColor.opacity(0.14), in: Capsule())
                if anomaly.severity != .unknown {
                    Text(anomaly.severity.rawValue).font(.caption.weight(.medium)).foregroundStyle(anomaly.severity.prodWatchColor)
                }
                Spacer(minLength: 6)
                Text("\(anomaly.count)×").font(.caption.weight(.medium)).foregroundStyle(Theme.text2).monospacedDigit()
            }
            Text(anomaly.summary).font(.subheadline).foregroundStyle(Theme.text)
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            Text(meta).font(.caption).foregroundStyle(Theme.text3).lineLimit(1)
            if let url = link {
                Link(destination: url) {
                    Label(anomaly.state == .fixReady ? "Open the pull request" : "Open the issue",
                          systemImage: anomaly.state == .fixReady ? "arrow.triangle.pull" : "arrow.up.right")
                        .font(.caption.weight(.semibold))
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
                Text(title).font(.subheadline.weight(.medium)).foregroundStyle(source.status == .declined ? Theme.text3 : Theme.text)
                if let e = source.error {
                    Text(e).font(.caption).foregroundStyle(Theme.destructive).lineLimit(2)
                }
            }
            Spacer(minLength: 6)
            Text(status).font(.caption.weight(.medium)).foregroundStyle(color)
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
