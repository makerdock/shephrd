import Foundation

/// The ⌘K palette's rows, off the render path (`CommandPalette`). `PaletteIndex` is one snapshot of what the palette
/// lists, taken from the store when the palette opens; `rows(for:)` filters and orders it for a query, a pure
/// function of the snapshot. `PaletteRowsCache` holds the snapshot and the rows per query for one opening, so the
/// palette's body never reads the store: a `state` or `state-patch` arriving while it is open doesn't re-render it or
/// re-rank anything, and typing re-ranks only on a new query. Tests: `CommandPaletteTests.swift`.
struct PaletteIndex {
    struct WorkspaceRow: Identifiable {
        var workspace: Workspace
        var isCurrent: Bool
        var archived: Bool
        var projectCount: Int
        var id: String { "ws:\(workspace.id)" }
    }

    struct ProjectRow: Identifiable {
        var orchestrator: Orchestrator
        var plan: ProjectPlan?
        var title: String
        var workspace: String
        var id: String { orchestrator.id }
    }

    /// An idea, archived ones included (tagged Archived; picking one unarchives it).
    struct IdeaRow: Identifiable {
        var idea: Idea
        var id: String { "idea:\(idea.id)" }
    }

    struct Rows {
        var workspaces: [WorkspaceRow]
        var projects: [ProjectRow]
        var ideas: [IdeaRow] = []
        /// One flat list, so ↑/↓ cross from one section into the next.
        var ids: [String] { workspaces.map(\.id) + projects.map(\.id) + ideas.map(\.id) }
        var isEmpty: Bool { workspaces.isEmpty && projects.isEmpty && ideas.isEmpty }
    }

    private var candidates: [PaletteSearch.Candidate]
    private var current: String?
    private var workspaceRows: [String: WorkspaceRow]
    /// Every Project in sidebar order.
    private var projects: [ProjectRow]
    private var ideaCandidates: [PaletteSearch.IdeaCandidate]
    private var ideaRows: [String: IdeaRow]

    @MainActor init(_ store: AppStore) {
        let workspaces = store.workspaces
        current = store.selectedWorkspace?.id
        candidates = workspaces.map { ws in
            PaletteSearch.Candidate(id: ws.id, name: ws.displayName,
                                    visitedAt: store.workspaceVisitedAt[AppStore.archiveKey(ws)], archived: store.isArchived(ws))
        }
        let current = current
        workspaceRows = Dictionary(zip(workspaces, candidates).map { ws, c in
            (ws.id, WorkspaceRow(workspace: ws, isCurrent: ws.id == current, archived: c.archived,
                                 projectCount: store.projects(in: ws).count))
        }, uniquingKeysWith: { a, _ in a })
        projects = workspaces.flatMap { ws in
            store.projects(in: ws).map { o in
                let plan = store.plan(for: o)
                return ProjectRow(orchestrator: o, plan: plan, title: plan?.title ?? o.displayName, workspace: ws.displayName)
            }
        }
        ideaCandidates = store.ideas.map {
            PaletteSearch.IdeaCandidate(id: $0.id, name: $0.name, updatedAt: $0.updatedAt, archived: $0.isArchived)
        }
        ideaRows = Dictionary(store.ideas.map { ($0.id, IdeaRow(idea: $0)) }, uniquingKeysWith: { a, _ in a })
    }

    /// Workspaces ranked by `PaletteSearch.workspaces` (most recently opened first when `query` is empty), then the
    /// Projects whose title, or less strongly their Workspace's name, fuzzy-matches, then the ideas
    /// (`PaletteSearch.ideas`: those in the Ideas list before archived ones).
    func rows(for query: String) -> Rows {
        let q = query.trimmingCharacters(in: .whitespaces)
        let workspaces = PaletteSearch.workspaces(candidates, current: current, query: q).compactMap { workspaceRows[$0] }
        let scored: [(offset: Int, row: ProjectRow, score: Int)] = projects.enumerated().compactMap { i, p in
            // A Project matches on its own title, or (less strongly) on its Workspace's name.
            let score = PaletteSearch.score(q, in: p.title) ?? PaletteSearch.score(q, in: p.workspace).map { $0 / 2 }
            return score.map { (i, p, $0) }
        }
        // Stable: equal scores keep the sidebar's order.
        let projects = scored.sorted { a, b in a.score != b.score ? a.score > b.score : a.offset < b.offset }.map(\.row)
        let ideas = PaletteSearch.ideas(ideaCandidates, query: q).compactMap { ideaRows[$0] }
        return Rows(workspaces: workspaces, projects: projects, ideas: ideas)
    }
}

/// One palette opening's snapshot and its rows per query. Not observable: `CommandPalette` keeps it in `@State`
/// purely as a cache, and the palette closing throws it away (the next ⌘K takes a fresh snapshot).
@MainActor
final class PaletteRowsCache {
    private var index: PaletteIndex?
    private var byQuery: [String: PaletteIndex.Rows] = [:]
    /// How many snapshots this cache has taken (one per opening; tests).
    private(set) var snapshots = 0

    func rows(for query: String, in store: AppStore) -> PaletteIndex.Rows {
        let index = self.index ?? {
            snapshots += 1
            return PaletteIndex(store)
        }()
        self.index = index
        if let rows = byQuery[query] { return rows }
        let rows = index.rows(for: query)
        byQuery[query] = rows
        return rows
    }
}
