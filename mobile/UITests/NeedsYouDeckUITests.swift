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
            let header = app.staticTexts["Inbox"].firstMatch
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

    /// The pager sits on the "N need you" line, and its arrows turn the page, on both segments.
    func testPagerIsOnTheHeaderLine() {
        continueAfterFailure = false
        for segment in ["supervisor", "standup"] {
            let app = launch(segment)
            let next = app.buttons["Next card"].firstMatch
            XCTAssertTrue(next.waitForExistence(timeout: 10))
            let seeAll = app.buttons["See all"].firstMatch
            XCTAssertEqual(next.frame.midY, seeAll.frame.midY, accuracy: 12)
            XCTAssertLessThan(next.frame.maxX, seeAll.frame.minX + 1)
            XCTAssertEqual(app.buttons.matching(identifier: "Next card").count, 1)
            next.tap()
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Card 2 of'")).firstMatch.waitForExistence(timeout: 3))
            app.terminate()
        }
    }

    /// On the Supervisor segment (a page that doesn't scroll) no card pushes the chat's composer off the screen, and a
    /// card taller than the deck scrolls vertically inside it.
    func testTallCardScrollsInsideTheDeck() {
        continueAfterFailure = false
        let app = launch("supervisor")
        let next = app.buttons["Next card"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 10))
        // The Supervisor's composer, by identifier (a draft in it hides the placeholder, so not by the placeholder alone); the
        // other pager pages have their own `composer.field`, so the one that is on screen.
        let composers = app.textFields.matching(identifier: "composer.field")
        let composer = composers.allElementsBoundByIndex.first { $0.isHittable } ?? composers.firstMatch
        if !composer.waitForExistence(timeout: 10) { print("NO COMPOSER:\n\(app.debugDescription)") }
        XCTAssertTrue(composer.exists, "no composer on the Supervisor segment")
        var scrolled = false
        var card = 1
        while true {
            XCTAssertTrue(composer.isHittable, "card \(card) pushes the composer away")
            let header = app.staticTexts.matching(identifier: "Inbox").allElementsBoundByIndex.first { $0.frame.minX >= 0 && $0.frame.minX < 120 }
            if let header {
                let before = header.frame.minY
                let from = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 180, dy: before + 130))
                from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: -110)))
                sleep(1)
                if header.frame.minY < before - 20 { scrolled = true; shot("supervisor-card\(card)-scrolled") }
            }
            guard next.isEnabled else { break }
            next.tap()
            sleep(1)
            card += 1
        }
        XCTAssertTrue(scrolled, "no tall card scrolled")
        // With the keyboard up the deck gives way: the composer stays in reach.
        composer.tap()
        sleep(2)
        shot("supervisor-keyboard")
        XCTAssertTrue(composer.isHittable, "the composer is out of reach with the keyboard up")
    }

    private func launch(_ segment: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-supervisorFixture", "-overviewSegment", segment]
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
}
