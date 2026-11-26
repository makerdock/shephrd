import SwiftUI

/// "All projects" (⋯ menu): every Workspace as a list, busiest first, with its Workspace agent and how many Sessions are
/// moving or need you. Tapping one switches the pager to it (`ProjectsHome`); a long-press offers its Standup.
struct WorkspacesView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let onSelect: (String) -> Void
    @State private var composio: ComposioStatus?
    /// `GET /api/settings`: the primary harness; nil until it loads or on a server without the route.
    @State private var harness: HarnessSettings?
    /// A row's long-press "Standup": that project's Standup sheet, over this list.
    @State private var standup: StandupScope?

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
                .contextMenu {
                    Button("Standup", systemImage: "text.badge.checkmark") { standup = StandupScope(workspaceId: ws.id) }
                }
            }
            ConnectedAppsSection(status: composio) { await loadComposio() }
            if let harness { HarnessSection(settings: harness, save: saveHarness) }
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
            await loadHarness()
        }
        .task { await loadComposio(); await loadHarness() }
        .sheet(item: $standup) { scope in
            NavigationStack { StandupSheet(workspaceId: scope.workspaceId) }
                .presentationBackground(Theme.sheet)
                .presentationDetents([.medium, .large])
        }
    }

    /// Connected apps (Composio). An older server without Composio, or no network, just leaves the section out.
    private func loadComposio() async {
        guard let client = store.client else { return }
        composio = try? await client.composio()
    }

    /// The primary harness. An older server without `/api/settings`, or no network, just leaves the section out.
    private func loadHarness() async {
        guard let client = store.client else { return }
        harness = try? await client.harnessSettings()
    }

    /// A picker moved: optimistic, then `PUT /api/settings` answers the stored object (the Mac may have moved the other level).
    private func saveHarness(_ next: HarnessSettings) async {
        harness = next
        guard let client = store.client else { return }
        if let saved = try? await client.setHarnessSettings(next) { harness = saved }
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

/// The primary harness ("All projects" → Agents): what a new Workspace agent tab, Project, Session, idea agent or
/// Worker starts on when nobody picks one (`GET`/`PUT /api/settings`, on the phone's allowlist). The Mac's
/// Settings → General edits the same two. Cloud Sessions and the Workspace agent's own chat always run Claude Code.
struct HarnessSection: View {
    let settings: HarnessSettings
    let save: (HarnessSettings) async -> Void

    var body: some View {
        Section {
            harnessPicker("New agents", keyPath: \.orchestrator)
            harnessPicker("New Workers", keyPath: \.worker)
        } header: {
            Text("Agents")
        } footer: {
            Text("The harness a new agent starts on when nobody picks one. Cloud Sessions and the Workspace agent's own chat always run Claude Code.")
        }
        .listRowBackground(Theme.surface1)
    }

    private func harnessPicker(_ title: String, keyPath: WritableKeyPath<HarnessSettings, TabAgentKind>) -> some View {
        Picker(title, selection: Binding(
            get: { settings[keyPath: keyPath] },
            set: { kind in var next = settings; next[keyPath: keyPath] = kind; Task { await save(next) } }
        )) {
            ForEach(TabAgentKind.allCases, id: \.self) { Text($0.displayName).tag($0) }
        }
        .foregroundStyle(Theme.text)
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

