import SwiftUI

/// "All projects" (⋯ menu): every Workspace as a list, busiest first, with its Workspace agent and how many Sessions are
/// moving or need you. Tapping one switches the pager to it (`ProjectsHome`).
struct WorkspacesView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let onSelect: (String) -> Void
    @State private var composio: ComposioStatus?

    var body: some View {
        List {
            if let error = store.error {
                Section { Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.footnote) }
            }
            ForEach(sorted) { ws in
                Button { onSelect(ws.id) } label: {
                    HStack(spacing: 12) {
                        ProjectIcon(name: ws.displayName, imageURL: ws.logoURL, ground: ws.logo?.ground, size: 34)
                        WorkspaceRow(workspace: ws)
                    }
                }
                .tint(.primary)
                .listRowBackground(Theme.surface1)
            }
            ConnectedAppsSection(status: composio)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.sheet)
        .navigationTitle("All projects")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { LiveBadge(live: store.live) }
            ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
        }
        .refreshable {
            await store.refresh()
            await loadComposio()
        }
        .task { await loadComposio() }
    }

    /// Connected apps (read-only). An older server without Composio, or no network, just leaves the section out.
    private func loadComposio() async {
        guard let client = store.client else { return }
        composio = try? await client.composio()
    }

    /// Busy Workspaces first, then by name.
    private var sorted: [Workspace] {
        store.workspaces.sorted { a, b in
            let (x, y) = (Self.active(a).count, Self.active(b).count)
            return x != y ? x > y : a.displayName.localizedCaseInsensitiveCompare(b.displayName) == .orderedAscending
        }
    }

    static func active(_ ws: Workspace) -> [Orchestrator] {
        ws.orchestrators.filter { !$0.isWorkspaceAgent && $0.archivedAt == nil && $0.completedAt == nil }
    }
}

private struct WorkspaceRow: View {
    let workspace: Workspace

    var body: some View {
        let active = WorkspacesView.active(workspace)
        let needs = active.filter { $0.needsYou || $0.phase == .needsYou }.count
        let working = active.filter { $0.status == .working }.count
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(workspace.displayName).font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
                Spacer()
                if needs > 0 { Pill(text: "\(needs) need you", color: Palette.warning) }
            }
            HStack(spacing: 10) {
                if let a = workspace.workspaceAgent { AgentStatusLabel(status: a.status) }
                Text(summary(active: active.count, working: working)).foregroundStyle(Theme.text2)
            }
            .font(.caption)
        }
        .padding(.vertical, 2)
    }

    private func summary(active: Int, working: Int) -> String {
        if active == 0 { return "No open Sessions" }
        return "\(active) Session\(active == 1 ? "" : "s")" + (working > 0 ? " · \(working) working" : "")
    }
}

struct LiveBadge: View {
    let live: Bool
    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(live ? Theme.done : Theme.idle).frame(width: 6, height: 6)
            Text(live ? "Live" : "Offline").font(.caption).foregroundStyle(Theme.text2)
        }
        .fixedSize()
    }
}

/// A 22pt capsule: the status colour at 16% with the status colour as text, optionally with a 12pt leading glyph.
/// `.secondary` gives the neutral pill: `surface2` with `text2`.
struct Pill: View {
    let text: String
    let color: Color
    var systemImage: String?
    var body: some View {
        let neutral = color == .secondary
        HStack(spacing: 4) {
            if let systemImage { Image(systemName: systemImage).font(.system(size: 11, weight: .semibold)) }
            Text(text).font(.caption.weight(.semibold)).lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 22)
        .background(neutral ? Theme.surface2 : color.opacity(0.16), in: Capsule())
        .foregroundStyle(neutral ? Theme.text2 : color)
        .fixedSize()
    }
}

struct AgentStatusLabel: View {
    let status: WorkspaceAgentStatus
    var body: some View {
        let (text, color): (String, Color) = switch status {
        case .working: ("Agent working", Theme.working)
        case .waiting: ("Agent waiting on you", Palette.warning)
        case .starting: ("Agent starting", Theme.working)
        case .error: ("Agent error", Palette.destructive)
        case .idle: ("Agent idle", .secondary)
        default: ("Agent off", .secondary)
        }
        // A dot rather than a sparkle: the status is the colour, not decoration.
        Label {
            Text(text)
        } icon: {
            Circle().fill(color).frame(width: 6, height: 6)
        }
        .foregroundStyle(color)
    }
}

/// The agent's status as words for the project header: secondary ink while it works, amber only when it waits on you.
struct AgentStatusText: View {
    let status: WorkspaceAgentStatus
    var body: some View {
        let (text, color): (String, Color) = switch status {
        case .working: ("Agent working", Theme.text2)
        case .waiting: ("Agent waiting on you", Theme.needs)
        case .starting: ("Agent starting", Theme.text2)
        case .error: ("Agent error", Theme.destructive)
        case .idle: ("Agent idle", Theme.text3)
        default: ("Agent off", Theme.text3)
        }
        Text(text).foregroundStyle(color).lineLimit(1)
    }
}

/// Outside apps connected through Composio, read-only: which are connected, and which Workspaces' Sessions may use
/// them. Connecting an app and the switches are on the Mac (Settings → Apps).
private struct ConnectedAppsSection: View {
    let status: ComposioStatus?

    var body: some View {
        if let s = status {
            Section {
                if !s.configured {
                    Text("Not set up. Add a Composio API key on your Mac in Settings → Apps.").font(.footnote).foregroundStyle(Theme.text2)
                } else {
                    ForEach(s.apps) { app in
                        HStack {
                            Text(app.name).foregroundStyle(Theme.text)
                            Spacer()
                            if app.connected { Pill(text: "Connected", color: Theme.done, systemImage: "checkmark") }
                            else { Text("Not connected").font(.caption).foregroundStyle(Theme.text3) }
                        }
                    }
                    ForEach(s.otherConnections) { c in
                        HStack {
                            Text(c.toolkit).foregroundStyle(Theme.text)
                            Spacer()
                            Text(c.isActive ? "Connected" : c.status.capitalized).font(.caption).foregroundStyle(c.isActive ? Theme.done : Theme.text3)
                        }
                    }
                    let on = s.workspaces.filter(\.sessions).map(\.name)
                    Text(on.isEmpty ? "Only the Workspace agents can use them." : "The Workspace agents, and Sessions in \(on.joined(separator: ", ")).")
                        .font(.caption).foregroundStyle(Theme.text2)
                    if let err = s.error { Label(err, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(Palette.warning) }
                }
            } header: {
                Text("Connected apps")
            } footer: {
                Text("Connect apps on your Mac (Settings → Apps). Sending anything waits for your OK on a Needs-you card.")
            }
            .listRowBackground(Theme.surface1)
        }
    }
}
