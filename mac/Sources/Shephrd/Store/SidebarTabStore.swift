import Foundation

/// The sidebar's current tab (`SidebarTab`, `Views/Sidebar/SidebarTabs.swift`): remembered in `prefs` under
/// `sidebarTab`, and switched by every navigation that lands on something only one tab lists, so ⌘K, `shephrd://`
/// links and notification clicks leave the sidebar showing where you went.
extension AppStore {
    static let sidebarTabKey = "sidebarTab"

    /// Switches the sidebar to `tab` (a no-op when it already shows it, so nothing observing it re-renders).
    func showSidebarTab(_ tab: SidebarTab) {
        guard sidebarTab != tab else { return }
        sidebarTab = tab
        prefs.set(tab.rawValue, forKey: Self.sidebarTabKey)
    }

    /// The tab `step` places from the current one (⌃⌘→ / ⌃⌘←), or nil past either end.
    func adjacentSidebarTab(_ step: Int) -> SidebarTab? { sidebarTab.neighbor(step) }
}
