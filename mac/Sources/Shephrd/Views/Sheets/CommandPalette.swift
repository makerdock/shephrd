import SwiftUI

// MARK: - ⌘K

/// "Jump to…": a filterable palette over every Workspace, then every Project in every Workspace. A Workspace row
/// selects that Workspace exactly as its sidebar row does (`AppStore.select(workspace:)`); a Project row jumps to its
/// tab. With nothing typed, the Workspaces you opened most recently come first and the current one last, marked
/// Current (`AppStore.paletteWorkspaces`). Typing fuzzy-matches names (`PaletteSearch`). ↑/↓ move, Return opens,
/// Esc closes. A Workspace's standup is its own quick action in the Workspace tab header, not listed here.
struct CommandPalette: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @State private var query: String
    @State private var highlighted = 0
    @FocusState private var focused: Bool

    /// `query` pre-fills the search field (`--render-command-palette`).
    init(query: String = "") { _query = State(initialValue: query) }

    private enum Item: Identifiable {
        case workspace(Workspace)
        case project(Orchestrator, plan: ProjectPlan?, title: String, workspace: String)

        var id: String {
            switch self {
            case .workspace(let ws): return "ws:\(ws.id)"
            case .project(let o, _, _, _): return o.id
            }
        }
    }

    /// Workspaces first, then Projects; one flat list, so ↑/↓ cross from one section into the other.
    private var items: (workspaces: [Item], projects: [Item]) {
        let workspaces = store.paletteWorkspaces(query: query).map(Item.workspace)
        let q = query.trimmingCharacters(in: .whitespaces)
        let all: [(item: Item, score: Int)] = store.workspaces.flatMap { ws in
            store.projects(in: ws).compactMap { o in
                let plan = store.plan(for: o)
                let title = plan?.title ?? o.displayName
                // A Project matches on its own title, or (less strongly) on its Workspace's name.
                let score = PaletteSearch.score(q, in: title) ?? PaletteSearch.score(q, in: ws.displayName).map { $0 / 2 }
                return score.map { (Item.project(o, plan: plan, title: title, workspace: ws.displayName), $0) }
            }
        }
        // Stable: equal scores keep the sidebar's order.
        let projects = all.enumerated().sorted { a, b in
            a.element.score != b.element.score ? a.element.score > b.element.score : a.offset < b.offset
        }.map(\.element.item)
        return (workspaces, projects)
    }

    var body: some View {
        let sections = items
        let list = sections.workspaces + sections.projects
        ZStack(alignment: .top) {
            Color.black.opacity(0.45)
                .onTapGesture { store.showPalette = false }
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").font(.system(size: 14)).foregroundStyle(Theme.icon)
                    if snapshot {
                        Text(query.isEmpty ? Self.prompt : query).font(Theme.font(16))
                            .foregroundStyle(query.isEmpty ? Theme.textFaint : Theme.textStrong)
                        Spacer()
                    } else {
                        TextField("", text: $query, prompt: Text(Self.prompt).foregroundStyle(Theme.textFaint))
                            .textFieldStyle(.plain).font(Theme.font(16)).foregroundStyle(Theme.textStrong)
                            .focused($focused)
                            .onSubmit { open(list) }
                            .onKeyPress(.upArrow) { move(-1, count: list.count) }
                            .onKeyPress(.downArrow) { move(1, count: list.count) }
                            .onKeyPress(.escape) { store.showPalette = false; return .handled }
                            .onChange(of: query) { highlighted = 0 }
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
                Rectangle().fill(Theme.line).frame(height: 1)
                // An off-screen render can't draw a ScrollView, so it gets the rows clipped to the same height.
                if snapshot {
                    rows(sections).frame(height: 400, alignment: .top).clipped()
                } else {
                    ScrollViewReader { proxy in
                        ScrollView { rows(sections) }
                            // Keep the highlighted row in view as ↑/↓ move it.
                            .onChange(of: highlighted) {
                                guard list.indices.contains(highlighted) else { return }
                                proxy.scrollTo(list[highlighted].id)
                            }
                    }
                    .frame(maxHeight: 400)
                }
            }
            .frame(width: 560)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.raised))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
            .shadow(color: .black.opacity(0.5), radius: 30, y: 14)
            .padding(.top, 110)
        }
        .onAppear { focused = true }
    }

    private static let prompt = "Jump to Workspace or project…"

    private func rows(_ sections: (workspaces: [Item], projects: [Item])) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if !sections.workspaces.isEmpty {
                header("Workspaces")
                ForEach(Array(sections.workspaces.enumerated()), id: \.element.id) { i, item in
                    row(item, index: i)
                }
            }
            if !sections.projects.isEmpty {
                header("Projects")
                ForEach(Array(sections.projects.enumerated()), id: \.element.id) { i, item in
                    row(item, index: sections.workspaces.count + i)
                }
            }
            if sections.workspaces.isEmpty && sections.projects.isEmpty {
                Text("No Workspace or project matches").font(Theme.font(13)).foregroundStyle(Theme.textFaint).padding(16)
            }
        }
        .padding(6)
    }

    private func header(_ title: String) -> some View {
        Text(title).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.textFaint)
            .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 2)
            .accessibilityAddTraits(.isHeader)
    }

    private func row(_ item: Item, index: Int) -> some View {
        Button { run(item) } label: {
            HStack(spacing: 12) {
                switch item {
                case .workspace(let ws):
                    WorkspaceLogoView(workspace: ws, size: 16)
                    Text(ws.displayName).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Spacer()
                    workspaceTrailing(ws)
                case .project(let o, let plan, let title, let workspace):
                    ProjectMarkIcon(mark: .of(o, plan: plan))
                    Text(title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Text(workspace).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                    Spacer()
                    Text(ProjectSummary.fraction(plan)).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(index == highlighted ? Theme.ink3 : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .id(item.id)
        .accessibilityAddTraits(index == highlighted ? .isSelected : [])
    }

    /// The current Workspace says so; the others show how many Projects they have, and Archived when they are.
    @ViewBuilder private func workspaceTrailing(_ ws: Workspace) -> some View {
        if ws.id == store.selectedWorkspace?.id {
            Text("Current").font(Theme.font(11, .medium)).foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .background(Capsule().fill(Theme.ink4))
        } else {
            let n = store.projects(in: ws).count
            HStack(spacing: 8) {
                if store.isArchived(ws) {
                    Text("Archived").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                }
                Text(n == 1 ? "1 project" : "\(n) projects").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
        }
    }

    private func move(_ d: Int, count n: Int) -> KeyPress.Result {
        guard n > 0 else { return .ignored }
        highlighted = (highlighted + d + n) % n
        return .handled
    }

    private func open(_ list: [Item]) {
        guard !list.isEmpty else { return }
        run(list[min(highlighted, list.count - 1)])
    }

    /// A Workspace row selects it as the sidebar does; a Project row jumps to its tab.
    private func run(_ item: Item) {
        store.showPalette = false
        switch item {
        case .workspace(let ws): store.select(workspace: ws.id)
        case .project(let o, _, _, _): store.jump(to: o.id)
        }
    }
}
