import SwiftUI

// MARK: - ⌘K

/// "Jump to…": a filterable palette over every Workspace, then every Project in every Workspace, then every idea
/// (archived ones too, tagged Archived: picking one unarchives it and opens its page). A Workspace row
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

    /// This opening's rows, snapshotted from the store once and memoized per query (`CommandPaletteRows.swift`), so
    /// neither a state update nor a re-render re-ranks them.
    @State private var cache = PaletteRowsCache()

    var body: some View {
        let sections = cache.rows(for: query, in: store)
        let list = sections.ids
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
                            .onSubmit { open(sections) }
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
                                proxy.scrollTo(list[highlighted])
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

    private static let prompt = "Jump to Workspace, project or idea…"

    private func rows(_ sections: PaletteIndex.Rows) -> some View {
        LazyVStack(alignment: .leading, spacing: 2) {
            if !sections.workspaces.isEmpty {
                header("Workspaces")
                ForEach(Array(sections.workspaces.enumerated()), id: \.element.id) { i, row in
                    workspaceRow(row, index: i)
                }
            }
            if !sections.projects.isEmpty {
                header("Projects")
                ForEach(Array(sections.projects.enumerated()), id: \.element.id) { i, row in
                    projectRow(row, index: sections.workspaces.count + i)
                }
            }
            if !sections.ideas.isEmpty {
                header("Ideas")
                ForEach(Array(sections.ideas.enumerated()), id: \.element.id) { i, row in
                    ideaRow(row, index: sections.workspaces.count + sections.projects.count + i)
                }
            }
            if sections.isEmpty {
                Text("No Workspace, project or idea matches").font(Theme.font(13)).foregroundStyle(Theme.textFaint).padding(16)
            }
        }
        .padding(6)
    }

    private func header(_ title: String) -> some View {
        Text(title).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.textFaint)
            .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 2)
            .accessibilityAddTraits(.isHeader)
    }

    /// A Workspace row selects it as the sidebar does.
    private func workspaceRow(_ row: PaletteIndex.WorkspaceRow, index: Int) -> some View {
        rowButton(id: row.id, index: index, action: { store.select(workspace: row.workspace.id) }) {
            WorkspaceLogoView(workspace: row.workspace, size: 16)
            Text(row.workspace.displayName).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
            Spacer()
            workspaceTrailing(row)
        }
    }

    /// A Project row jumps to its tab.
    private func projectRow(_ row: PaletteIndex.ProjectRow, index: Int) -> some View {
        rowButton(id: row.id, index: index, action: { store.jump(to: row.orchestrator.id) }) {
            ProjectMarkIcon(mark: .of(row.orchestrator, plan: row.plan))
            Text(row.title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
            Text(row.workspace).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
            Spacer()
            Text(ProjectSummary.fraction(row.plan)).font(Theme.font(12.5)).foregroundStyle(Theme.text)
        }
    }

    /// An idea row opens its page, unarchiving it first when it is archived.
    private func ideaRow(_ row: PaletteIndex.IdeaRow, index: Int) -> some View {
        let idea = row.idea
        return rowButton(id: row.id, index: index, action: { store.openIdeaFromPalette(idea) }) {
            Image(systemName: idea.isNote ? "note.text" : "lightbulb").font(.system(size: 13)).foregroundStyle(Theme.icon)
                .frame(width: 16)
            Text(idea.name).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
            Spacer()
            if idea.isArchived {
                Text("Archived").font(Theme.font(11, .medium)).foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Capsule().fill(Theme.ink4))
            }
            if !idea.isNote {
                Text(IdeaProgressSummary.label(idea)).font(Theme.font(12.5)).foregroundStyle(Theme.text).monospacedDigit()
            }
        }
    }

    private func rowButton<Label: View>(id: String, index: Int, action: @escaping () -> Void,
                                        @ViewBuilder label: () -> Label) -> some View {
        Button {
            store.showPalette = false
            action()
        } label: {
            HStack(spacing: 12) { label() }
                .padding(.horizontal, 12).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(index == highlighted ? Theme.ink3 : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .id(id)
        .accessibilityAddTraits(index == highlighted ? .isSelected : [])
    }

    /// The current Workspace says so; the others show how many Projects they have, and Archived when they are.
    @ViewBuilder private func workspaceTrailing(_ row: PaletteIndex.WorkspaceRow) -> some View {
        if row.isCurrent {
            Text("Current").font(Theme.font(11, .medium)).foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .background(Capsule().fill(Theme.ink4))
        } else {
            let n = row.projectCount
            HStack(spacing: 8) {
                if row.archived {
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

    /// Return opens the highlighted row: the Workspace, Project or idea it stands for.
    private func open(_ sections: PaletteIndex.Rows) {
        let n = sections.workspaces.count + sections.projects.count + sections.ideas.count
        guard n > 0 else { return }
        let i = min(highlighted, n - 1)
        let p = sections.workspaces.count, q = p + sections.projects.count
        store.showPalette = false
        if i < p {
            store.select(workspace: sections.workspaces[i].workspace.id)
        } else if i < q {
            store.jump(to: sections.projects[i - p].orchestrator.id)
        } else {
            store.openIdeaFromPalette(sections.ideas[i - q].idea)
        }
    }
}
