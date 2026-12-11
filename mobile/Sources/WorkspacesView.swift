import SwiftUI

/// "All projects" (⋯ menu): every Workspace as a list, busiest first, with its Workspace agent and how many Sessions are
/// moving or need you. Tapping one switches the pager to it (`ProjectsHome`); a long-press offers its Standup. The search
/// field filters by name with the Mac palette's fuzzy match (`PaletteSearch`); ⌘F on the home opens the list searching.
struct WorkspacesView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    /// Set by ⌘F: focus the search field on open (and clear it). A binding, not a value: the sheet's content is built
    /// from a render of the home that ran before ⌘F, which would hand over a stale `false`.
    var startSearching: Binding<Bool> = .constant(false)
    /// Typed into the search field on open (`-homeFixture search <query>`).
    var initialQuery = ""
    let onSelect: (String) -> Void
    @State private var query = ""
    /// The search field has focus (⌘F).
    @FocusState private var searching: Bool
    @State private var composio: ComposioStatus?
    /// A row's long-press "Standup": that project's Standup sheet, over this list.
    @State private var standup: StandupScope?

    var body: some View {
        List {
            if let notice = store.serverNotice {
                Section {
                    ServerNoticeBanner(notice: notice, server: store.connection?.displayName ?? "the server", compact: true)
                        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                }
            }
            // While it restarts every request fails: the notice says why.
            if let error = store.error, store.serverNotice != .restarting {
                Section { Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(HomeTone.warning).font(.footnote) }
            }
            let shown = filtered
            if shown.isEmpty, !query.isEmpty {
                Text("No project matches “\(query)”").foregroundStyle(Theme.text3).listRowBackground(Theme.surface1)
            }
            ForEach(shown) { ws in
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
            if query.isEmpty {
                ConnectedAppsSection(status: composio) { await loadComposio() }
                Section {
                    NavigationLink { PhoneSettingsView(closable: false) } label: { Label("Settings", systemImage: "gearshape") }
                        .foregroundStyle(Theme.text)
                } footer: {
                    Text("Which harness and model agents run on, and Instabox.")
                }
                .listRowBackground(Theme.surface1)
            }
        }
        // Above the list, not a row in it: a row isn't built yet when the sheet appears, so ⌘F couldn't focus it.
        .safeAreaInset(edge: .top, spacing: 0) {
            searchField
                .padding(.horizontal, 14).frame(height: 40)
                // Aqua: a capsule on the tinted ground, like the Mac's "Jump to…" field.
                .background(Theme.surface2, in: Capsule())
                .padding(.horizontal, Theme.Space.margin).padding(.top, 8).padding(.bottom, 4)
                .background(Theme.sheet)
        }
        .onAppear {
            if !initialQuery.isEmpty { query = initialQuery }
            if startSearching.wrappedValue {
                searching = true
                startSearching.wrappedValue = false
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.sheet)
        // Rows slide to their new place as the query narrows the list or a refresh reorders it.
        .motion(value: filtered.map(\.id))
        .motion(value: store.error)
        .motion(value: store.serverNotice)
        .navigationTitle("All projects")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { LiveBadge(live: store.live, notice: store.serverNotice) }
            ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
        }
        .refreshable {
            await store.refresh()
            await loadComposio()
        }
        .task { await loadComposio() }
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

    /// A plain field rather than `.searchable`: that one couldn't be focused from ⌘F on iOS 27 (neither `isPresented`
    /// nor `searchFocused` took). Return opens the best match.
    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(Theme.text3)
            TextField("Search projects", text: $query)
                .focused($searching)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit { if let first = filtered.first { onSelect(first.id) } }
            if !query.isEmpty {
                Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.text3) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear")
            }
        }
    }

    /// `sorted`, or with a query the ones whose name matches, best match first.
    private var filtered: [Workspace] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return sorted }
        return sorted.compactMap { ws in PaletteSearch.score(q, in: ws.displayName).map { (ws, $0) } }
            .enumerated().sorted { $0.element.1 != $1.element.1 ? $0.element.1 > $1.element.1 : $0.offset < $1.offset }
            .map(\.element.0)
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
                // Aqua: a row that waits on you carries the aqua count badge.
                if needs > 0 {
                    Pill(text: "\(needs) need you", color: Theme.needs)
                        .contentTransition(.numericText())
                        .motionTransition(Motion.item)
                }
            }
            HStack(spacing: 10) {
                if let a = workspace.workspaceAgent { AgentStatusLabel(status: a.status) }
                Text(summary(active: active.count, working: working)).foregroundStyle(Theme.text2)
            }
            .font(.caption)
        }
        .padding(.vertical, 2)
        .motion(Motion.quick, value: needs)
    }

    private func summary(active: Int, working: Int) -> String {
        if active == 0 { return "No open Sessions" }
        return "\(active) Session\(active == 1 ? "" : "s")" + (working > 0 ? " · \(working) working" : "")
    }
}

struct LiveBadge: View {
    let live: Bool
    /// The server is updating or restarting (`MobileStore.serverNotice`): said here in place of Live / Offline.
    let notice: ServerNotice?

    private var label: String {
        switch notice {
        case .updating: return "Updating"
        case .restarting: return "Restarting"
        case nil: return live ? "Live" : "Offline"
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            Circle().fill(live ? Theme.done : Theme.idle).frame(width: 6, height: 6)
            Text(label).font(.caption).foregroundStyle(Theme.text2)
        }
        .fixedSize()
    }
}

/// A 22pt capsule: the status colour at 16% with the status colour as text, optionally with a 12pt leading glyph.
/// `.secondary` gives the neutral pill: `surface2` with `text2`.
/// Aqua: `Theme.needs` gives the "needs you" badge, the aqua fill with `onNeeds` text (aqua is a fill, never a tint).
struct Pill: View {
    let text: String
    let color: Color
    var systemImage: String?
    var body: some View {
        let neutral = color == .secondary
        let needs = color == Theme.needs
        HStack(spacing: 4) {
            if let systemImage { Image(systemName: systemImage).font(.system(size: 11, weight: .semibold)) }
            Text(text).font(.caption.weight(.semibold)).lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 22)
        .background(needs ? Theme.needs : neutral ? Theme.surface2 : color.opacity(0.16), in: Capsule())
        .foregroundStyle(needs ? Theme.onNeeds : neutral ? Theme.text2 : color)
        .fixedSize()
    }
}

struct AgentStatusLabel: View {
    let status: WorkspaceAgentStatus
    var body: some View {
        let (text, color): (String, Color) = switch status {
        case .working: ("Agent working", Theme.working)
        case .waiting: ("Agent waiting on you", Theme.needsText)
        case .starting: ("Agent starting", Theme.working)
        case .error: ("Agent error", Theme.destructive)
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
/// Aqua: "waiting on you" is `needsText` (deep aqua on paper, aqua on the dark page), no longer amber.
struct AgentStatusText: View {
    let status: WorkspaceAgentStatus
    var body: some View {
        let (text, color): (String, Color) = switch status {
        case .working: ("Agent working", Theme.text2)
        case .waiting: ("Agent waiting on you", Theme.needsText)
        case .starting: ("Agent starting", Theme.text2)
        case .error: ("Agent error", Theme.destructive)
        case .idle: ("Agent idle", Theme.text3)
        default: ("Agent off", Theme.text3)
        }
        Text(text).foregroundStyle(color).lineLimit(1)
            .contentTransition(.opacity)
            .motion(Motion.quick, value: text)
    }
}

/// Colours this half of the app needs that `Theme` has no token for (Aqua redesign): a warning that is not "needs
/// you" (an unreachable Mac, a failed clone, an expiring pairing). Aqua is kept for what waits on you, so these take
/// the Mac's `Theme.warning` amber, used small: a glyph, a word.
enum HomeTone {
    static let warning = Color(light: 0xB45309, dark: 0xF59E0B)
}

