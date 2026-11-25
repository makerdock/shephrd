import Foundation

/// The sidebar's two tabs (Arc-style spaces, `SidebarTabs`): the Workspaces (with today's calendar) and the Ideas.
/// Overview, the fleet summary and the load indicator stay pinned outside them. `AppStore.sidebarTab` holds the
/// current one and remembers it across launches; navigating to an idea or a Workspace switches to its tab.
enum SidebarTab: String, CaseIterable, Identifiable, Sendable {
    case workspaces
    case ideas

    var id: String { rawValue }

    var title: String {
        switch self {
        case .workspaces: "Workspaces"
        case .ideas: "Ideas"
        }
    }

    /// The page's position in the pager, left to right.
    var index: Int { Self.allCases.firstIndex(of: self) ?? 0 }

    /// The tab `step` places to the right (`-1` the left), or nil past either end.
    func neighbor(_ step: Int) -> SidebarTab? {
        let i = index + step
        return Self.allCases.indices.contains(i) ? Self.allCases[i] : nil
    }
}
