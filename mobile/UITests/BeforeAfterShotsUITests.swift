import XCTest

/// The PR's before/after screenshots: the Supervisor tab, and the Inbox with a short and a long card. Run on the new code
/// and on the base commit (scripts/nomac-verify-inbox.sh), writing to `SHOTS_DIR`. Uses no identifier the base lacks.
final class BeforeAfterShotsUITests: XCTestCase {
    private func launch(_ extra: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-supervisorFixture"] + extra
        app.launch()
        return app
    }

    private func shot(_ name: String) {
        let png = XCUIScreen.main.screenshot().pngRepresentation
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["SHOTS_DIR"] {
            try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    private func openInbox(_ app: XCUIApplication) {
        let tab = app.buttons["Inbox"].firstMatch
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        tab.tap()
        XCTAssertTrue(app.buttons["Close the Inbox"].waitForExistence(timeout: 5))
        sleep(1)
    }

    func testShots() {
        let name = ProcessInfo.processInfo.environment["SHOTS_PREFIX"] ?? "shot"
        var app = launch([])
        sleep(3)
        shot("\(name)-supervisor-tab")
        app.terminate()

        app = launch(["-fixtureCards", "2"])
        openInbox(app)
        shot("\(name)-inbox-short-card")
        app.terminate()

        app = launch(["-fixtureCards", "2", "-fixtureTall"])
        openInbox(app)
        let details = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Details'")).firstMatch
        if details.waitForExistence(timeout: 3) { details.tap(); sleep(1) }
        shot("\(name)-inbox-long-card")
        app.terminate()
    }
}
