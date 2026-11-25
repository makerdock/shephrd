import XCTest
@testable import Shephrd

/// The sidebar's "Closed & archived" section (`ClosedSessionsSection`). Regression: #177 took the Projects list out of
/// the Workspace agent tab, and with it the only way back to closed and archived Sessions (reopen / restore).
@MainActor
final class ClosedSessionsSectionTests: XCTestCase {
    private func demoStore() -> AppStore {
        let suite = "dev.shephrd.tests.closed-sessions"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        return store
    }

    func testListsEveryClosedSessionAndArchivedItemNewestFirst() throws {
        let store = demoStore()
        var ws = try XCTUnwrap(store.workspaces.first { $0.id == "wA" })
        // An archived live tab joins them; live tabs that aren't archived stay on the tab strip only.
        let i = try XCTUnwrap(ws.orchestrators.firstIndex { $0.id == "wA:levanto" })
        ws.orchestrators[i].archivedAt = Date().timeIntervalSince1970 * 1000
        let ids = ClosedArchived.entries(in: ws, projects: ws.orchestrators).map(\.id)
        XCTAssertEqual(ids, ["wA:levanto", "cs_pricing", "cs_wallet", "cs_onboard"],
                       "archived just now, archived 40 min ago, closed yesterday, archived 2 days ago")
    }

    func testEmptyWhenNothingIsClosedOrArchived() throws {
        let store = demoStore()
        var ws = try XCTUnwrap(store.workspaces.first { $0.id == "wA" })
        ws.closedSessions = []
        XCTAssertTrue(ClosedArchived.entries(in: ws, projects: ws.orchestrators).isEmpty, "the section hides itself")
    }

    func testReopenFromTheSidebarLandsOnTheNewTab() throws {
        let store = demoStore()
        store.select(tab: .workspaceAgent)
        store.showOverview = true
        let closed = try XCTUnwrap(store.closedSession("cs_wallet"))
        store.landReopened(closed, tabId: "wA:wallet2", go: true)
        XCTAssertEqual(store.selectedWorkspaceId, "wA")
        XCTAssertFalse(store.showOverview)
        XCTAssertEqual(store.tabByWorkspace["wA"], .project("wA:wallet2"))
    }

    func testReopenWithoutGoOnlyMovesFromItsOwnTranscript() throws {
        let store = demoStore()
        store.select(tab: .workspaceAgent)
        let closed = try XCTUnwrap(store.closedSession("cs_wallet"))
        store.landReopened(closed, tabId: "wA:wallet2", go: false)
        XCTAssertEqual(store.tabByWorkspace["wA"], .workspaceAgent, "the transcript's Reopen doesn't yank another tab")
        store.openClosed(closed)
        store.landReopened(closed, tabId: "wA:wallet2", go: false)
        XCTAssertEqual(store.tabByWorkspace["wA"], .project("wA:wallet2"))
    }

    /// Codex review on #183: the transcript's Reopen answering after you moved to the Overview doesn't pull you back.
    func testReopenWithoutGoKeepsWhereYouNavigatedMeanwhile() throws {
        let store = demoStore()
        let closed = try XCTUnwrap(store.closedSession("cs_wallet"))
        store.openClosed(closed)
        store.showOverview = true
        store.landReopened(closed, tabId: "wA:wallet2", go: false)
        XCTAssertTrue(store.showOverview, "still on the Overview")
        XCTAssertEqual(store.tabByWorkspace["wA"], .project("wA:wallet2"), "the Workspace's tab is the reopened one when you go back")
    }
}
