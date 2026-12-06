import SwiftUI

/// A Workspace's Prod watch data sources on the Todo page, as a folded group like "Scheduled": a status chip per source
/// (detected, connected, declined, error), from the SSE `prodwatch` event (`MobileStore.prodWatchState`). Read-only and it
/// calls no route at all: `GET /prodwatch` and the datasources routes are Mac only (404 on the phone, `lan/lan.test.ts`),
/// so connecting, declining and keys stay on the Mac. The connect cards themselves are ordinary Needs-you cards that this
/// phone already answers (Connect / Not this one). Nil state, or no source in this Workspace, shows nothing.
struct ProdWatchSection: View {
    let workspaceId: String
    @Environment(MobileStore.self) private var store
    @State private var open = false

    var body: some View {
        let sources = (store.prodWatchState?.sources ?? []).filter { $0.workspaceId == workspaceId }
            .sorted { ($0.kind.rawValue, $0.id) < ($1.kind.rawValue, $1.id) }
        if !sources.isEmpty {
            VStack(spacing: 0) {
                Button {
                    withAnimation(.snappy) { open.toggle() }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "waveform.path.ecg").foregroundStyle(Theme.working)
                        Text("Prod watch").font(.callout.weight(.medium)).foregroundStyle(Theme.text)
                        Text("\(sources.count)").font(.callout).foregroundStyle(Theme.text3)
                        Spacer()
                        Image(systemName: "chevron.down").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text3)
                            .rotationEffect(.degrees(open ? 180 : 0))
                    }
                    .padding(.horizontal, 16).frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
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

    private var title: String {
        switch source.kind {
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
