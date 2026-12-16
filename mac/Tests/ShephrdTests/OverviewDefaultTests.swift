import XCTest
@testable import Shephrd

/// The app opens on the Overview page, on its Overview subtab; deep links still leave it on purpose.
@MainActor
final class OverviewDefaultTests: XCTestCase {
    private func store() -> AppStore {
        let s = AppStore(demo: true)
        DemoData.load(into: s)
        s.connection = .demo
        return s
    }

    func testTheOverviewSubtabIsFirstAndTheDefault() {
        XCTAssertEqual(OverviewTab.allCases, [.overview, .supervisor, .standup])
        XCTAssertEqual(AppStore(demo: true).overviewTab, .overview)
    }

    func testLaunchOpensTheOverviewOnce() {
        let s = store()
        XCTAssertFalse(s.showOverview)
        s.openOnOverviewOnce()
        XCTAssertTrue(s.showOverview)
        XCTAssertEqual(s.overviewTab, .overview)
        // Later state loads don't pull the user back from a Workspace.
        s.select(workspace: "wA")
        s.openOnOverviewOnce()
        XCTAssertFalse(s.showOverview)
    }

    func testTheSidebarEntryOpensTheOverviewSubtab() {
        let s = store()
        s.showOverviewTab(.supervisor)
        s.openOverview()
        XCTAssertTrue(s.showOverview)
        XCTAssertEqual(s.overviewTab, .overview)
    }

    func testSupervisorTabStaysOneClickAway() {
        let s = store()
        s.openOverview()
        s.showOverviewTab(.supervisor)
        XCTAssertEqual(s.overviewTab, .supervisor)
    }

    func testDeepLinksStillLeaveTheOverview() {
        let s = store()
        s.openOnOverviewOnce()
        s.open(Links.attention(cardId: "blocked:wA:coinbase.lead", workspaceId: "wA"))
        XCTAssertFalse(s.showOverview)
        s.openOverview()
        s.openStandup("wA")
        XCTAssertFalse(s.showOverview)
    }
}
