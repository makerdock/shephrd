import SwiftUI

/// Settings → Memory: everything in Shephrd's long-term memory, newest first (`GET /memory`), narrowed by Workspace, kind
/// and words, and deleted one at a time (`DELETE /memory/:id`) after a confirm that quotes it. A delete takes only what was
/// learned: the chat, card or PR it came from stays.
struct MemorySettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var model: MemoryListModel
    @State private var filter: MemoryFilter
    @State private var confirming: MemoryEntry?
    /// Ids whose whole text is shown.
    @State private var expanded: Set<Int> = []
    /// Off-screen renders pass a filled model in, since `.task` doesn't run there.
    private let snapshot: Bool

    init(preview: MemoryListModel? = nil, filter: MemoryFilter = MemoryFilter()) {
        snapshot = preview != nil
        _model = State(initialValue: preview ?? MemoryListModel())
        _filter = State(initialValue: filter)
    }

    /// One load per server and filter.
    private struct LoadKey: Hashable {
        var serverId: String
        var filter: MemoryFilter
    }

    var body: some View {
        SettingsPage(status: status,
                     lead: "What Shephrd picked up from your chats, decisions, reports and PRs, and reminds its agents of. Deleting a memory makes Shephrd forget it. The chat or card it came from stays.") {
            if model.phase == .unsupported {
                SettingsNotice(text: "Update the server to see this.", isError: false)
            } else {
                filters
                list
                if let message = model.actionError { SettingsNotice(text: message) }
            }
        }
        .task(id: LoadKey(serverId: store.serverId, filter: filter)) { await load() }
        .onChange(of: store.serverId) { _, _ in
            // The old server's Workspaces and ids mean nothing here.
            confirming = nil
            expanded = []
            filter = MemoryFilter()
        }
        .confirmationDialog("Delete this memory?", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            presenting: confirming) { m in
            Button("Delete Memory", role: .destructive) { Task { await model.delete(m) } }
        } message: { m in
            Text(Self.confirmText(m, workspace: workspaceName(m.workspaceId)))
        }
    }

    private func load() async {
        guard !snapshot else { return }
        if store.demo {
            model.connect(serverId: store.serverId, fetch: { filter, _ in MemoryFixtures.page(filter) }, remove: { MemoryDeleteResult(removed: [$0]) })
        } else {
            let api = store.api
            model.connect(serverId: store.serverId, fetch: { try await api.memories($0, before: $1) }, remove: { try await api.deleteMemory(id: $0) })
        }
        // Typing: one request when it pauses, not one per letter.
        if !filter.trimmedQuery.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
        guard !Task.isCancelled else { return }
        await model.load(filter)
    }

    private var status: Text {
        switch model.phase {
        case .loading: return SettingsStatusText.make("", "Reading the memory…")
        case .unsupported: return SettingsStatusText.make("", "This server is older than this page.")
        case .failed: return SettingsStatusText.make("", "The memory couldn't be read.")
        case .loaded:
            let n = model.total
            return SettingsStatusText.make("\(n.formatted()) \(n == 1 ? "memory" : "memories")", filter.narrows ? "match." : "in all.")
        }
    }

    // MARK: Filters

    private var scopeOptions: [(value: MemoryFilter.Scope, title: String)] {
        var options: [(value: MemoryFilter.Scope, title: String)] = [(value: .all, title: "All Workspaces"), (value: .global, title: "Global")]
        for w in store.workspaces { options.append((value: .workspace(w.id), title: w.displayName)) }
        return options
    }

    private var kindOptions: [(value: MemoryKind?, title: String)] {
        var options: [(value: MemoryKind?, title: String)] = [(value: nil, title: "All kinds")]
        for k in MemoryKind.listed { options.append((value: Optional(k), title: k.title)) }
        return options
    }

    private var filters: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField("Search memories", text: $filter.query).textFieldStyle(.settingsTextField)
                .accessibilityLabel("Search memories")
            HStack(spacing: 8) {
                SettingsMenuPicker("Workspace", selection: $filter.scope, options: scopeOptions)
                SettingsMenuPicker("Kind", selection: $filter.kind, options: kindOptions)
                Spacer(minLength: 0)
                if filter.narrows {
                    Button("Clear") { filter = MemoryFilter() }.buttonStyle(.settingsGhost)
                        .accessibilityLabel("Clear the search and filters")
                }
            }
        }
    }

    // MARK: The list

    @ViewBuilder private var list: some View {
        SettingsSection(title: "Memories") {
            switch model.phase {
            case .loading, .unsupported:
                SettingsSkeleton(rows: 5)
            case .failed(let message):
                SettingsRow(title: "Couldn't load the memories", subtitle: message) {
                    Button("Retry") { Task { await model.retry() } }
                }
            case .loaded:
                if model.entries.isEmpty {
                    empty
                } else {
                    ForEach(model.entries) { m in row(m) }
                    if model.nextBefore != nil { more }
                }
            }
        }
    }

    @ViewBuilder private var empty: some View {
        if filter.narrows {
            SettingsRow(title: "No memories match", subtitle: "Try other words, another kind or All Workspaces.")
        } else {
            SettingsRow(title: "Nothing remembered yet", subtitle: "Preferences, decisions and results show up here as you work with your agents.")
        }
    }

    private var more: some View {
        SettingsRow(title: "Showing \(model.entries.count.formatted()) of \(model.total.formatted())", tone: Theme.text) {
            Button(model.loadingMore ? "Loading…" : "Show more") { Task { await model.loadMore() } }
                .disabled(model.loadingMore)
                .accessibilityLabel("Show more memories")
        }
    }

    private func row(_ m: MemoryEntry) -> some View {
        let long = Self.isLong(m.text)
        let open = expanded.contains(m.id)
        return SettingsRowFrame {
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(verbatim: m.text).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                        .lineLimit(open ? nil : 3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    HStack(spacing: 8) {
                        SettingsTag(text: m.kind.title)
                        Text(verbatim: detail(m)).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                        if long {
                            Button(open ? "Show less" : "Show all") {
                                if open { expanded.remove(m.id) } else { expanded.insert(m.id) }
                            }
                            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                            .accessibilityLabel(open ? "Show less of this memory" : "Show the whole memory")
                        }
                    }
                }
                Spacer(minLength: 8)
                Button("Delete…") { confirming = m }
                    .buttonStyle(.settingsGhost)
                    .disabled(model.deleting.contains(m.id))
                    .accessibilityLabel("Delete memory: \(m.excerpt(80))")
            }
        }
        .fixedSize(horizontal: false, vertical: true) // a tight page must not squash a three-line memory onto the next row
        .accessibilityElement(children: .contain)
    }

    /// "lumen-app · 12 Nov 2026 · old, unused".
    private func detail(_ m: MemoryEntry) -> String {
        var parts = [workspaceName(m.workspaceId), m.date.formatted(date: .abbreviated, time: .omitted)]
        if m.stale { parts.append("old, unused") }
        return parts.joined(separator: " · ")
    }

    /// A Workspace's name; its id when it isn't open on this server any more.
    private func workspaceName(_ id: String) -> String {
        if id.isEmpty { return "Global" }
        return store.workspaces.first { $0.id == id }?.displayName ?? "Workspace \(id)"
    }

    /// Text that three lines can't show.
    static func isLong(_ text: String) -> Bool {
        text.count > 240 || text.split(separator: "\n", omittingEmptySubsequences: false).count > 3
    }

    /// The confirm: the memory itself, its kind and Workspace, and what goes with it.
    static func confirmText(_ m: MemoryEntry, workspace: String) -> String {
        var s = "\u{201C}\(m.excerpt())\u{201D}\n\(m.kind.title), \(workspace). Shephrd forgets it for good; this can't be undone."
        if m.folded > 0 { s += m.folded == 1 ? " An older memory merged into it goes too." : " \(m.folded) older memories merged into it go too." }
        return s + " The chat or card it came from stays."
    }
}

/// Made-up memories for `--demo` and `--render-settings`.
enum MemoryFixtures {
    private static func entry(_ id: Int, _ kind: MemoryKind, _ workspaceId: String, _ text: String, daysAgo: Double, stale: Bool = false, folded: Int = 0) -> MemoryEntry {
        MemoryEntry(id: id, kind: kind, workspaceId: workspaceId, ref: "req_demo\(id)", text: text,
                    ts: (Date().timeIntervalSince1970 - daysAgo * 86_400) * 1000, stale: stale, folded: folded)
    }

    static let entries: [MemoryEntry] = [
        entry(9, .preference, "wA", "Keep replies short, three lines at most.", daysAgo: 0.2, folded: 2),
        entry(8, .decision, "wA", "Decided \"Which cache for sessions?\": SQLite", daysAgo: 1),
        entry(7, .fact, "wB", "Staging runs on Railway.", daysAgo: 2),
        entry(6, .preference, "", "Always answer in British English.", daysAgo: 4),
        entry(5, .note, "wA", "Digest of 6 updates on the checkout work: profiling the page, the first PR opened, tests green, review asked for two changes, both made, the PR merged and the box closed. The slow query was the plan list, which read every request twice; it reads each one once now and the page opens in half the time.", daysAgo: 20, folded: 6),
        entry(4, .report, "wZ", "Reminder added: renew the certificate", daysAgo: 80, stale: true),
    ]

    /// The demo's answer to `GET /memory`, with the same filters.
    static func page(_ filter: MemoryFilter) -> MemoryPage {
        let words = filter.trimmedQuery.lowercased().split(separator: " ")
        let hits = entries.filter { m in
            switch filter.scope {
            case .all: break
            case .global: if !m.workspaceId.isEmpty { return false }
            case .workspace(let id): if m.workspaceId != id { return false }
            }
            if let kind = filter.kind, m.kind != kind { return false }
            let text = m.text.lowercased()
            return words.allSatisfy { text.contains($0) }
        }
        return MemoryPage(entries: hits, nextBefore: nil, total: hits.count)
    }

    /// Worst case: one unbroken word, a wall of lines, a kind this app doesn't know, and more pages behind it.
    static var worst: MemoryPage {
        MemoryPage(entries: [
            entry(12, .fact, "wA", String(repeating: "averylongunbrokenidentifier", count: 14), daysAgo: 0),
            entry(11, .unknown, "a-workspace-that-was-closed-long-ago-with-a-long-id", (1...12).map { "Line \($0) of a pasted list" }.joined(separator: "\n"), daysAgo: 1, stale: true, folded: 120),
        ], nextBefore: "1.1", total: 4412)
    }
}
