import XCTest
@testable import Shephrd

/// The app opens on the Overview page (the sidebar's "Supervisor" entry); deep links still leave it on purpose.
@MainActor
final class OverviewDefaultTests: XCTestCase {
    private func store() -> AppStore {
        let s = AppStore(demo: true)
        DemoData.load(into: s)
        s.connection = .demo
        return s
    }

    func testSubtabsAreUnchanged() {
        XCTAssertEqual(OverviewTab.allCases, [.supervisor, .standup])
        XCTAssertEqual(AppStore(demo: true).overviewTab, .supervisor)
    }

    func testLaunchOpensTheOverviewPageOnce() {
        let s = store()
        XCTAssertFalse(s.showOverview)
        s.openOnOverviewOnce()
        XCTAssertTrue(s.showOverview)
        XCTAssertEqual(s.overviewTab, .supervisor)
        // Later state loads don't pull the user back from a Workspace.
        s.select(workspace: "wA")
        s.openOnOverviewOnce()
        XCTAssertFalse(s.showOverview)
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
