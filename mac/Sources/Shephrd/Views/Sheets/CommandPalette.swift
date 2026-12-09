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
    /// The highlighted row's ink shape is one matched shape, so ↑/↓ slide it from row to row.
    @Namespace private var highlight
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// False for the first frame, so the sheet scales up into place.
    @State private var settled = false

    // Aqua redesign (the mock's `.pal`): a raised sheet (radius 22, `Theme.sheet`, the one place a shadow is right: it
    // floats over the window), a large borderless input over an ink underline, grouped rows with the name over a small
    // muted line, the highlighted row ink, and a mono footer of key hints. The scrim fades; the sheet settles from
    // slightly small (`Motion.overlay`, from `RootView`).
    var body: some View {
        let sections = cache.rows(for: query, in: store)
        let list = sections.ids
        let shape = RoundedRectangle(cornerRadius: Theme.radiusSheet, style: .continuous)
        ZStack(alignment: .top) {
            // The scrim is dark in both appearances (the mock's rgba(4, 10, 11, 0.55)).
            Color(hex: 0x040A0B, opacity: 0.55)
                .onTapGesture { store.showPalette = false }
                .accessibilityHidden(true)
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    if snapshot {
                        Text(query.isEmpty ? Self.prompt : query).font(Theme.font(18, .medium)).tracking(-0.18)
                            .foregroundStyle(query.isEmpty ? Theme.text : Theme.textStrong)
                        Spacer()
                    } else {
                        TextField("", text: $query, prompt: Text(Self.prompt).foregroundStyle(Theme.text))
                            .textFieldStyle(.plain).font(Theme.font(18, .medium)).tracking(-0.18).foregroundStyle(Theme.textStrong)
                            .focused($focused)
                            .onSubmit { open(sections) }
                            .onKeyPress(.upArrow) { move(-1, count: list.count) }
                            .onKeyPress(.downArrow) { move(1, count: list.count) }
                            .onKeyPress(.escape) { store.showPalette = false; return .handled }
                            .onChange(of: query) { highlighted = 0 }
                            .accessibilityLabel("Jump to")
                    }
                }
                .padding(.horizontal, 22)
                .frame(height: 64)
                Rectangle().fill(Theme.ink).frame(height: 1.5)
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
                // The key hints (the mock's `.foot`).
                HStack(spacing: 18) {
                    Text("↑↓ move")
                    Text("↩ open")
                    Text("esc close")
                    Spacer(minLength: 0)
                }
                .font(Theme.mono(12)).foregroundStyle(Theme.text)
                .padding(.horizontal, 22).padding(.vertical, 12)
                .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
                .accessibilityElement(children: .combine)
            }
            .frame(width: 660)
            .background(shape.fill(Theme.sheet))
            .clipShape(shape)
            .overlay(shape.strokeBorder(Theme.line))
            .shadow(color: Color(hex: 0x000000, opacity: 0.4), radius: 40, y: 30)
            .padding(.top, 104)
            // It settles from slightly small as it opens (the scale of `Motion.overlay`; `RootView` fades the whole layer).
            .scaleEffect(settled || snapshot || reduceMotion ? 1 : 0.97, anchor: .top)
            // The ink shape slides to the highlighted row; the list settles as typing narrows it.
            .motion(Motion.quick, value: highlighted)
            .motion(Motion.standard, value: list)
        }
        .onAppear {
            focused = true
            withAnimation(Motion.standard) { settled = true }
        }
    }

    private static let prompt = "Jump to Workspace, project or idea…"

    private func rows(_ sections: PaletteIndex.Rows) -> some View {
        LazyVStack(alignment: .leading, spacing: 0) {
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
                Text("No Workspace, project or idea matches").font(Theme.font(13)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 10).padding(.vertical, 18)
                    .motionTransition(Motion.item)
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 10)
    }

    private func header(_ title: String) -> some View {
        Text(title).font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
            .padding(.horizontal, 10).padding(.top, 14).padding(.bottom, 4)
            .accessibilityAddTraits(.isHeader)
    }

    /// A row's two lines (the mock's `.row b` and `.row small`): the name, and a small muted line under it.
    private func lines(_ name: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
            if !detail.isEmpty {
                Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).monospacedDigit()
            }
        }
    }

    /// "Current", "Archived" (the mock's `.tag`).
    private func tag(_ text: String) -> some View {
        Text(text).font(Theme.font(11, .semibold)).foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 8).frame(height: 20)
            .background(Capsule().fill(Theme.raised))
    }

    /// A Workspace row selects it as the sidebar does.
    private func workspaceRow(_ row: PaletteIndex.WorkspaceRow, index: Int) -> some View {
        let n = row.projectCount
        return rowButton(id: row.id, index: index, action: { store.select(workspace: row.workspace.id) }) {
            WorkspaceLogoView(workspace: row.workspace, size: 20)
            lines(row.workspace.displayName, n == 1 ? "1 project" : "\(n) projects")
            Spacer()
            workspaceTrailing(row)
        }
    }

    /// A Project row jumps to its tab.
    private func projectRow(_ row: PaletteIndex.ProjectRow, index: Int) -> some View {
        let fraction = ProjectSummary.fraction(row.plan)
        return rowButton(id: row.id, index: index, action: { store.jump(to: row.orchestrator.id) }) {
            ProjectMarkIcon(mark: .of(row.orchestrator, plan: row.plan), size: 12).frame(width: 20)
            lines(row.title, fraction.isEmpty ? row.workspace : "\(row.workspace) · \(fraction)")
            Spacer()
        }
    }

    /// An idea row opens its page, unarchiving it first when it is archived.
    private func ideaRow(_ row: PaletteIndex.IdeaRow, index: Int) -> some View {
        let idea = row.idea
        return rowButton(id: row.id, index: index, action: { store.openIdeaFromPalette(idea) }) {
            Image(systemName: idea.isNote ? "note.text" : "lightbulb").font(.system(size: 13)).foregroundStyle(Theme.icon)
                .frame(width: 20)
            lines(idea.name, idea.isNote ? "Note" : IdeaProgressSummary.label(idea))
            Spacer()
            if idea.isArchived { tag("Archived") }
        }
    }

    private func rowButton<Label: View>(id: String, index: Int, action: @escaping () -> Void,
                                        @ViewBuilder label: () -> Label) -> some View {
        let on = index == highlighted
        let shape = RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous)
        return Button {
            store.showPalette = false
            action()
        } label: {
            // The highlighted row is ink; what is in it draws for an ink ground (`onInk`).
            HStack(spacing: 10) { label() }
                .onInk(on)
                .padding(.horizontal, 10).padding(.vertical, 8)
                .background {
                    if on { shape.fill(Theme.ink).matchedGeometryEffect(id: "highlight", in: highlight) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .id(id)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    /// The current Workspace says so; the others show how many Projects they have, and Archived when they are.
    /// Aqua redesign: the project count is the row's small line now; this is only the tag.
    @ViewBuilder private func workspaceTrailing(_ row: PaletteIndex.WorkspaceRow) -> some View {
        if row.isCurrent {
            tag("Current")
        } else if row.archived {
            tag("Archived")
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
