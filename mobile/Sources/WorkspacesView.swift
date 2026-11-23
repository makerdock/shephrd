import SwiftUI

/// Home: every Workspace with its Workspace agent and how many Sessions are moving or need you.
struct WorkspacesView: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        List {
            if let error = store.error {
                Section { Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.footnote) }
            }
            ForEach(sorted) { ws in
                NavigationLink(value: ws.id) {
                    WorkspaceRow(workspace: ws)
                }
            }
        }
        .navigationTitle("Workspaces")
        .navigationDestination(for: String.self) { id in WorkspaceView(workspaceId: id) }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { LiveBadge(live: store.live) }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if let c = store.connection {
                        Text(c.url.host ?? "")
                        Text("Paired until \(Date(timeIntervalSince1970: c.expiresAt / 1000).formatted(date: .abbreviated, time: .omitted))")
                    }
                    Button("Unpair this phone", role: .destructive) { store.unpair() }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .refreshable { await store.refresh() }
        .overlay {
            if store.state == nil && store.error == nil { ProgressView("Connecting to your Mac…") }
        }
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
                Text(workspace.displayName).font(.headline)
                Spacer()
                if needs > 0 { Pill(text: "\(needs) need you", color: Palette.warning) }
            }
            HStack(spacing: 10) {
                if let a = workspace.workspaceAgent { AgentStatusLabel(status: a.status) }
                Text(summary(active: active.count, working: working)).foregroundStyle(.secondary)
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
        HStack(spacing: 5) {
            Circle().fill(live ? Palette.ok : Color.gray).frame(width: 7, height: 7)
            Text(live ? "Live" : "Offline").font(.caption.weight(.medium)).foregroundStyle(.secondary)
        }
        .fixedSize()
        .padding(.horizontal, 4)
    }
}

struct Pill: View {
    let text: String
    let color: Color
    var body: some View {
        Text(text).font(.caption2.weight(.semibold))
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(color.opacity(0.18), in: Capsule())
            .foregroundStyle(color)
    }
}

struct AgentStatusLabel: View {
    let status: WorkspaceAgentStatus
    var body: some View {
        let (text, color): (String, Color) = switch status {
        case .working: ("Agent working", Palette.accent)
        case .waiting: ("Agent waiting on you", Palette.warning)
        case .starting: ("Agent starting", Palette.accent)
        case .error: ("Agent error", Palette.destructive)
        case .idle: ("Agent idle", .secondary)
        default: ("Agent off", .secondary)
        }
        Label(text, systemImage: "sparkles").foregroundStyle(color)
    }
}
