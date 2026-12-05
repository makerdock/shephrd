import SwiftUI

/// Hardware-keyboard shortcuts on the phone and iPad. Every key comes from the shared `ShortcutCatalog` (the Mac's menu
/// reads the same table). Where they are bound:
/// - the home (`ProjectsHome.homeKeys`): ⌘K Jump to…, ⌘↑/↓ and ⌥⌘↑/↓ previous/next page, ⌘←/→ and ⌥⌘←/→ the project's
///   Chat / Todo / Artifacts tabs, ⌥⌘N the Needs-you inbox, ⌘, Settings, ⌘F search the Workspaces list;
/// - the composer (ChatView.swift): Return and ⌘Return send, ⇧Return / ⌥Return a newline;
/// - every sheet and viewer: esc closes (`escapeDismisses`); the media viewer ←/→; the artifact browser ⌘[ ⌘] ⌘R ⌘F.
/// An iPhone has no ⌘-hold overlay, so the Jump sheet lists the keys under its results.

// MARK: - Hidden key buttons

extension View {
    /// Buttons that exist only for their keyboard shortcuts: invisible, untappable and hidden from VoiceOver.
    func keyCommands<Keys: View>(@ViewBuilder _ keys: () -> Keys) -> some View {
        background {
            ZStack { keys() }
                .opacity(0)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    /// esc closes the sheet or full-screen cover this is the root of (`dismiss` of its presentation).
    func escapeDismisses() -> some View { modifier(EscapeDismiss()) }
}

private struct EscapeDismiss: ViewModifier {
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content.keyCommands {
            Button("Close") { dismiss() }.shortcut(.dismiss)
        }
    }
}

// MARK: - Recents

/// When each page (the Overview or a Workspace) was last on screen on this phone, for the Jump sheet's order with no
/// query (most recent first, as the Mac's palette does with `workspaceVisitedAt`).
enum JumpRecents {
    static let key = "jumpRecents"

    static func all(_ defaults: UserDefaults = .standard) -> [String: Double] {
        defaults.dictionary(forKey: key) as? [String: Double] ?? [:]
    }

    static func visit(_ id: String, _ defaults: UserDefaults = .standard) {
        var map = all(defaults)
        map[id] = Date().timeIntervalSince1970 * 1000
        // Only the newest 50, so the map doesn't grow without end.
        if map.count > 50 { map = Dictionary(uniqueKeysWithValues: map.sorted { $0.value > $1.value }.prefix(50).map { ($0.key, $0.value) }) }
        defaults.set(map, forKey: key)
    }
}

// MARK: - Jump to…

/// Where a Jump sheet row goes (`ProjectsHome.jump`).
enum JumpTarget: Hashable {
    case overview
    case workspace(String)
    case session(workspaceId: String, id: String)
    case idea(String)
}

/// ⌘K, or the search button in the Overview's header: one field over every Workspace, open Session and idea, ranked
/// by the Mac palette's fuzzy match (`PaletteSearch`, shared). ↑/↓ move the highlight, Return opens it, esc closes.
struct JumpSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    /// The page on screen, ranked last with no query (picking it goes nowhere).
    var current: String?
    var initialQuery = ""
    let onPick: (JumpTarget) -> Void

    @State private var query = ""
    @State private var highlighted = 0
    @FocusState private var fieldFocused: Bool

    struct Row: Identifiable, Hashable {
        enum Kind { case overview, workspace, session, idea }
        var target: JumpTarget
        var kind: Kind
        var title: String
        var subtitle: String?
        var needsYou = false
        var workspace: Workspace?
        var id: JumpTarget { target }
    }

    var body: some View {
        let rows = Self.rows(query: query, store: store, current: current)
        NavigationStack {
            VStack(spacing: 0) {
                field(rows)
                List {
                    if rows.isEmpty {
                        Text("Nothing matches “\(query)”").foregroundStyle(Theme.text3).listRowBackground(Color.clear)
                    }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                        Button { pick(row) } label: { label(row, highlighted: i == highlighted) }
                            .listRowBackground(i == highlighted ? Theme.surface3 : Theme.surface1)
                    }
                    if query.isEmpty { keysSection }
                }
                .scrollContentBackground(.hidden)
                .listStyle(.insetGrouped)
            }
            .background(Theme.sheet)
            .navigationTitle("Jump to")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
        }
        .escapeDismisses()
        .onAppear {
            query = initialQuery
            fieldFocused = true
        }
        .onChange(of: query) { highlighted = 0 }
    }

    private func field(_ rows: [Row]) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(Theme.text3)
            TextField("Workspaces, Sessions, ideas", text: $query)
                .focused($fieldFocused)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit { if rows.indices.contains(highlighted) { pick(rows[highlighted]) } }
                .onKeyPress(.downArrow) { move(1, in: rows) }
                .onKeyPress(.upArrow) { move(-1, in: rows) }
            if !query.isEmpty {
                Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.text3) }
                    .accessibilityLabel("Clear")
            }
            Text(ShortcutCatalog.for(.jumpTo).label)
                .font(.caption.monospaced()).foregroundStyle(Theme.text3)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .background(Theme.surface3, in: RoundedRectangle(cornerRadius: 5))
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 14).frame(height: 44)
        .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, Theme.Space.margin).padding(.top, 8).padding(.bottom, 4)
    }

    private func move(_ delta: Int, in rows: [Row]) -> KeyPress.Result {
        guard !rows.isEmpty else { return .ignored }
        highlighted = (highlighted + delta + rows.count) % rows.count
        return .handled
    }

    private func pick(_ row: Row) {
        onPick(row.target)
        dismiss()
    }

    @ViewBuilder private func label(_ row: Row, highlighted: Bool) -> some View {
        HStack(spacing: 12) {
            switch row.kind {
            case .workspace:
                if let ws = row.workspace {
                    ProjectIcon(name: ws.displayName, imageURL: ws.logoURL, ground: ws.logo?.ground, size: 28)
                }
            case .overview: symbol("square.grid.2x2")
            case .session: symbol("bubble.left.and.text.bubble.right")
            case .idea: symbol("lightbulb")
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(row.title).foregroundStyle(Theme.text).lineLimit(1)
                if let s = row.subtitle { Text(s).font(.caption).foregroundStyle(Theme.text3).lineLimit(1) }
            }
            Spacer(minLength: 0)
            if row.needsYou {
                Text("Needs you").font(.caption2.weight(.semibold)).foregroundStyle(Theme.onNeeds)
                    .padding(.horizontal, 6).padding(.vertical, 2).background(Theme.needs, in: Capsule())
            }
            if highlighted {
                Image(systemName: "return").font(.caption).foregroundStyle(Theme.text3).accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text2)
            .frame(width: 28, height: 28).background(Theme.surface3, in: RoundedRectangle(cornerRadius: 7))
    }

    /// The phone's keys, since an iPhone has no ⌘-hold overlay to show them.
    private var keysSection: some View {
        Section("Keyboard") {
            ForEach(Self.hints, id: \.action) { s in
                HStack {
                    Text(s.title).foregroundStyle(Theme.text2)
                    Spacer()
                    Text(s.label).font(.callout.monospaced()).foregroundStyle(Theme.text3)
                }
                .font(.callout)
                .accessibilityElement(children: .combine)
            }
        }
        .listRowBackground(Theme.surface1)
    }

    /// One line per thing the keyboard does on the home (the ⌥⌘ "while typing" pairs collapse into their ⌘ line).
    static let hints: [Shortcut] = [.jumpTo, .previousWorkspace, .nextWorkspace, .previousTab, .nextTab, .send,
                                    .needsYou, .search, .settings, .dismiss].map(ShortcutCatalog.for)

    /// The rows for `query`: Workspaces (and the Overview), then open Sessions, then ideas. With no query, the pages
    /// you opened most recently come first, Sessions that need you lead theirs, and ideas are capped at five.
    static func rows(query: String, store: MobileStore, current: String?) -> [Row] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let recents = JumpRecents.all()
        let workspaces = store.workspaces
        var candidates = workspaces.map {
            PaletteSearch.Candidate(id: $0.id, name: $0.displayName, visitedAt: recents[$0.id], archived: false)
        }
        candidates.insert(PaletteSearch.Candidate(id: OverviewPage.id, name: "Overview", visitedAt: recents[OverviewPage.id],
                                                  archived: false), at: 0)
        var rows: [Row] = PaletteSearch.workspaces(candidates, current: current, query: q).compactMap { id in
            if id == OverviewPage.id { return Row(target: .overview, kind: .overview, title: "Overview", subtitle: "Needs you and standups") }
            guard let ws = workspaces.first(where: { $0.id == id }) else { return nil }
            let needs = store.needsYou(ws.id).count
            return Row(target: .workspace(ws.id), kind: .workspace, title: ws.displayName,
                       subtitle: needs > 0 ? "\(needs) need\(needs == 1 ? "s" : "") you" : nil, workspace: ws)
        }

        let sessions: [(o: Orchestrator, ws: Workspace, score: Int)] = workspaces.flatMap { ws in
            WorkspacesView.active(ws).compactMap { o in
                PaletteSearch.score(q, in: o.displayName).map { (o, ws, $0) }
            }
        }
        let ranked = sessions.sorted { a, b in
            if a.score != b.score { return a.score > b.score }
            let (an, bn) = (a.o.needsYou || a.o.phase == .needsYou, b.o.needsYou || b.o.phase == .needsYou)
            if an != bn { return an }
            return (a.o.lastActivityAt ?? 0) > (b.o.lastActivityAt ?? 0)
        }
        rows += ranked.prefix(q.isEmpty ? 8 : 30).map { s in
            Row(target: .session(workspaceId: s.ws.id, id: s.o.id), kind: .session, title: s.o.displayName,
                subtitle: s.ws.displayName, needsYou: s.o.needsYou || s.o.phase == .needsYou)
        }

        let ideas = store.ideas ?? []
        let ideaIds = PaletteSearch.ideas(ideas.map {
            PaletteSearch.IdeaCandidate(id: $0.id, name: $0.name, updatedAt: $0.updatedAt, archived: $0.archived != nil)
        }, query: q)
        rows += ideaIds.prefix(q.isEmpty ? 5 : 20).compactMap { id in
            ideas.first { $0.id == id }.map {
                Row(target: .idea($0.id), kind: .idea, title: $0.name.isEmpty ? "Untitled idea" : $0.name,
                    subtitle: $0.archived != nil ? "Idea · archived" : "Idea")
            }
        }
        return rows
    }
}
