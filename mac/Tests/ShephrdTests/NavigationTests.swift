import XCTest
@testable import Shephrd

/// The ⌘↑/⌘↓ and ⌘←/⌘→ selection rule (`Navigation.adjacent`) and the lists the store feeds it.
final class NavigationTests: XCTestCase {
    // MARK: Navigation.adjacent

    func testStepsForwardAndBack() {
        let items = ["a", "b", "c"]
        XCTAssertEqual(Navigation.adjacent(items, from: "b", by: 1), "c")
        XCTAssertEqual(Navigation.adjacent(items, from: "b", by: -1), "a")
    }

    func testStopsAtTheEndsWithoutWrapping() {
        let items = ["a", "b", "c"]
        XCTAssertNil(Navigation.adjacent(items, from: "a", by: -1))
        XCTAssertNil(Navigation.adjacent(items, from: "c", by: 1))
    }

    func testSingleItemGoesNowhere() {
        XCTAssertNil(Navigation.adjacent(["a"], from: "a", by: 1))
        XCTAssertNil(Navigation.adjacent(["a"], from: "a", by: -1))
    }

    func testEmptyListGoesNowhere() {
        XCTAssertNil(Navigation.adjacent([String](), from: nil, by: 1))
        XCTAssertNil(Navigation.adjacent([String](), from: "a", by: -1))
    }

    func testCurrentOutsideTheListEntersAtTheNearEnd() {
        // An archived Workspace can still be the open one: the keys bring you back into the list.
        XCTAssertEqual(Navigation.adjacent(["a", "b"], from: "z", by: 1), "a")
        XCTAssertEqual(Navigation.adjacent(["a", "b"], from: "z", by: -1), "b")
        XCTAssertEqual(Navigation.adjacent(["a", "b"], from: nil, by: 1), "a")
    }

    func testTabSelectionsStep() {
        let tabs: [TabSelection] = [.workspaceAgent, .project("p1"), .project("p2")]
        XCTAssertEqual(Navigation.adjacent(tabs, from: .workspaceAgent, by: 1), .project("p1"))
        XCTAssertEqual(Navigation.adjacent(tabs, from: .project("p1"), by: -1), .workspaceAgent)
        XCTAssertNil(Navigation.adjacent(tabs, from: .workspaceAgent, by: -1))
        XCTAssertNil(Navigation.adjacent(tabs, from: .project("p2"), by: 1))
    }

    // MARK: Store lists (demo fixtures: wA, wB, wC, wD in sidebar order)

    @MainActor private func demoStore() -> AppStore {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.archivedWorkspaceKeys = []
        // Keep every fixture Workspace out of auto-archive (it only applies to idle ones), so the test is about the
        // manual Archived set alone.
        for i in store.state!.workspaces.indices {
            for j in store.state!.workspaces[i].orchestrators.indices {
                store.state!.workspaces[i].orchestrators[j].status = .working
            }
        }
        return store
    }

    @MainActor func testWorkspacesSkipArchived() {
        let store = demoStore()
        XCTAssertEqual(store.navigableWorkspaceIds, ["wA", "wB", "wC", "wD"])
        store.archivedWorkspaceKeys = ["wB"]
        XCTAssertEqual(store.navigableWorkspaceIds, ["wA", "wC", "wD"])

        store.selectedWorkspaceId = "wA"
        XCTAssertNil(store.adjacentWorkspace(-1))
        store.stepWorkspace(1)
        XCTAssertEqual(store.selectedWorkspaceId, "wC")
        store.stepWorkspace(1)
        XCTAssertEqual(store.selectedWorkspaceId, "wD")
        store.stepWorkspace(1) // the end: stays put
        XCTAssertEqual(store.selectedWorkspaceId, "wD")
        store.stepWorkspace(-1)
        XCTAssertEqual(store.selectedWorkspaceId, "wC")
    }

    @MainActor func testTabsAreWorkspaceAgentThenProjects() {
        let store = demoStore()
        store.selectedWorkspaceId = "wB"
        XCTAssertEqual(store.navigableTabs, [.workspaceAgent, .project("wB:vault"), .project("wB:audit")])
        XCTAssertEqual(store.selectedTab, .workspaceAgent)
        store.stepTab(-1)
        XCTAssertEqual(store.selectedTab, .workspaceAgent)
        store.stepTab(1)
        store.stepTab(1)
        XCTAssertEqual(store.selectedTab, .project("wB:audit"))
        store.stepTab(1)
        XCTAssertEqual(store.selectedTab, .project("wB:audit"))
        // Tabs are per Workspace: another Workspace keeps its own.
        store.selectedWorkspaceId = "wC"
        XCTAssertEqual(store.selectedTab, .workspaceAgent)
        XCTAssertEqual(store.adjacentTab(1), .project("wC:gate"))
        store.stepTab(1)
        XCTAssertNil(store.adjacentTab(1)) // a single Project: nowhere further
    }

    // MARK: Open cards keep a Workspace out of Archive

    @MainActor private func card(_ id: String, _ ws: String) -> AttentionItem {
        AttentionItem(id: id, workspaceId: ws, kind: .approval, title: "t", summary: "s", at: 1,
                      orchestratorId: nil, paneId: nil, requestId: nil, pr: nil, options: [], actions: ["dismiss"])
    }

    @MainActor func testOpenCardKeepsWorkspaceOutOfArchive() {
        let store = demoStore()
        let ws = store.state!.workspaces.first { $0.id == "wB" }!
        // Archived by hand: archived until a card arrives, back to archived when the last one clears.
        store.archivedWorkspaceKeys = [AppStore.archiveKey(ws)]
        XCTAssertTrue(store.isArchived(ws))
        store.attention["wB"] = [card("c1", "wB")]
        XCTAssertFalse(store.isArchived(ws))
        XCTAssertTrue(store.activeWorkspaces.contains { $0.id == "wB" })
        store.attention["wB"] = []
        XCTAssertTrue(store.isArchived(ws))
        // A snoozed card still counts, quietly.
        store.attentionSnoozed["wB"] = [card("c2", "wB")]
        XCTAssertFalse(store.isArchived(ws))
        XCTAssertEqual(store.attentionCount("wB"), 0)
    }
}
