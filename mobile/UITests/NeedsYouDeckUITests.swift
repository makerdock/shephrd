import XCTest

/// The Needs-you deck on `-supervisorFixture` (no server): screenshots at rest and after one swipe, so the deck's
/// alignment and paging can be checked by eye. With `SHOTS_DIR=<dir>` it also writes the PNGs there.
final class NeedsYouDeckUITests: XCTestCase {
    func testDeckRestsOnTheLeadingEdge() {
        continueAfterFailure = false
        for segment in ["supervisor", "standup"] {
            let app = XCUIApplication()
            app.launchArguments = ["-supervisorFixture"] + (segment == "standup" ? ["-overviewSegment", "standup"] : [])
            app.launch()
            let header = app.staticTexts["Needs you"].firstMatch
            XCTAssertTrue(header.waitForExistence(timeout: 10))
            sleep(2)
            shot("\(segment)-rest")
            // Swipe on the card itself (its title row), one card to the left.
            let start = header.coordinate(withNormalizedOffset: CGVector(dx: 2.0, dy: 6))
            start.press(forDuration: 0.05, thenDragTo: header.coordinate(withNormalizedOffset: CGVector(dx: -2.0, dy: 6)))
            sleep(2)
            shot("\(segment)-swiped")
            if segment == "standup" {
                // The queue under the card: tapping its third line swipes the deck to that card.
                let line = app.buttons.containing(NSPredicate(format: "label CONTAINS 'Needs-you cards go stale'")).firstMatch
                if line.waitForExistence(timeout: 3) { line.tap(); sleep(2); shot("standup-queue-tap") }
            }
            app.terminate()
        }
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
}
