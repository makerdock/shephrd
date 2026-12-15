import XCTest
@testable import Shephrd

/// The Workspace drawer's pure parts (WorkspaceDrawer.swift): the chip's words, the open-sections string, the open
/// request count.
final class WorkspaceDrawerTests: XCTestCase {
    func testChipSaysCountsAndProdWatchMode() {
        XCTAssertEqual(WorkspaceDrawerSummary.chip(scheduled: 3, prodWatch: .off, anomalies: 0), "3 automations · Prod watch off")
        XCTAssertEqual(WorkspaceDrawerSummary.chip(scheduled: 0, prodWatch: .detectOnly, anomalies: 2), "No automations · Prod watch detect-only")
        XCTAssertEqual(WorkspaceDrawerSummary.chip(scheduled: 1, prodWatch: .on, anomalies: 4), "1 automation · Prod watch · 4 open")
        XCTAssertEqual(WorkspaceDrawerSummary.chip(scheduled: 20, prodWatch: .on, anomalies: 0), "20 automations · Prod watch on")
    }

    func testChipOmitsProdWatchUntilItsModeIsKnown() {
        XCTAssertEqual(WorkspaceDrawerSummary.chip(scheduled: 2, prodWatch: nil, anomalies: 0), "2 automations")
    }

    func testOpenSectionsRoundTripInDrawerOrder() {
        XCTAssertEqual(DrawerSection.parse(DrawerSection.defaultOpen), ["scheduled", "prodwatch"])
        XCTAssertEqual(DrawerSection.raw(["playbook", "scheduled", "standup"]), "scheduled,standup,playbook")
        XCTAssertEqual(DrawerSection.parse(""), [])
    }

    func testOpenRequestsSkipsDoneAndCancelled() {
        func r(_ s: RequestStatus) -> RequestRecord { RequestRecord(id: UUID().uuidString, workspaceId: "w", text: "t", prompt: nil, status: s) }
        XCTAssertEqual(WorkspaceDrawerSummary.openRequests([r(.open), r(.inProgress), r(.review), r(.done), r(.cancelled)]), 3)
    }
}
