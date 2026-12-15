import XCTest

/// The Workspace agent's Stop and queued inputs on the phone, on `-agentActivityFixture` (no server): the row shows while
/// the agent works, Stop is big enough to tap, and "· 4 queued" opens the read-only list.
final class AgentActivityUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-agentActivityFixture"] + extra + ["-selectedWorkspace", "fx0", "-projectMode.fx0", "chat"]
        app.launch()
        return app
    }

    func testStopAndQueue() {
        let app = launch()
        let stop = app.buttons["Stop the Workspace agent"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(stop.frame.height, 43.5)
        XCTAssertGreaterThanOrEqual(stop.frame.width, 43.5)
        app.buttons["4 queued"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["4 queued"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'You, in this turn'")).firstMatch.exists)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Reminder: '")).firstMatch.exists)
        app.navigationBars["4 queued"].buttons["Done"].tap()
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
    }

    func testOlderServer() {
        // The count alone (no `queue` on the wire) is text, not a button; a refused Stop says what to do.
        let app = launch(["no-list", "old-server"])
        XCTAssertTrue(app.staticTexts["· 4 queued"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["4 queued"].exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Update Shephrd'")).firstMatch.exists)
    }
}
