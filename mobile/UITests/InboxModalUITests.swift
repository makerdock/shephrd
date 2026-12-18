import XCTest

/// The Overview's Inbox tab (InboxModal.swift) on `-supervisorFixture`: open, page, pull down to dismiss, and the cases that
/// must not dismiss. With `SHOTS_DIR=<dir>` (`TEST_RUNNER_SHOTS_DIR` through xcodebuild) it also writes the PNGs there.
final class InboxModalUITests: XCTestCase {
    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-supervisorFixture"] + extra
        app.launch()
        return app
    }

    private func openInbox(_ app: XCUIApplication) {
        let tab = app.buttons["Inbox"].firstMatch
        XCTAssertTrue(tab.waitForExistence(timeout: 10), "no Inbox tab")
        tab.tap()
        XCTAssertTrue(app.buttons["Close the Inbox"].waitForExistence(timeout: 5), "the Inbox sheet did not open")
        sleep(1)
    }

    private func isOpen(_ app: XCUIApplication) -> Bool { app.buttons["Close the Inbox"].exists }

    private func pullDown(_ app: XCUIApplication, from y: CGFloat, by dy: CGFloat, velocity: XCUIGestureVelocity = .default) {
        let w = app.windows.firstMatch.frame
        let start = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w.width * 0.5, dy: y))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: dy)), withVelocity: velocity, thenHoldForDuration: 0)
    }

    func testOpenPageAndPullDownDismissesToThePreviousTab() {
        continueAfterFailure = false
        for segment in ["supervisor", "standup"] {
            let app = launch(["-overviewSegment", segment])
            openInbox(app)
            shot("\(segment)-inbox-open")
            // Page to the next card.
            let next = app.buttons["Next card"].firstMatch
            XCTAssertTrue(next.waitForExistence(timeout: 3))
            let h = app.windows.firstMatch.frame.height
            let w = app.windows.firstMatch.frame.width
            let card = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w * 0.8, dy: h * 0.4))
            card.press(forDuration: 0.05, thenDragTo: card.withOffset(CGVector(dx: -w * 0.6, dy: 0)))
            sleep(1)
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Card 2 of'")).firstMatch.waitForExistence(timeout: 3), "the swipe did not page")
            shot("\(segment)-inbox-paged")
            // Pull down from the top of the card.
            pullDown(app, from: h * 0.25, by: h * 0.5, velocity: .fast)
            sleep(1)
            XCTAssertFalse(isOpen(app), "a pull from the top did not dismiss")
            let tab = app.buttons[segment == "standup" ? "Standup" : "Supervisor"].firstMatch
            XCTAssertTrue(tab.isSelected, "the previous tab is not selected again")
            shot("\(segment)-inbox-dismissed")
            app.terminate()
        }
    }

    func testShortSlowPullSpringsBack() {
        let app = launch()
        openInbox(app)
        let h = app.windows.firstMatch.frame.height
        pullDown(app, from: h * 0.25, by: h * 0.1, velocity: .slow)
        sleep(1)
        XCTAssertTrue(isOpen(app), "a short, slow pull dismissed it")
        XCTAssertTrue(app.buttons["Close the Inbox"].isHittable)
    }

    func testPullInsideAScrolledCardScrollsInsteadOfDismissing() {
        let app = launch(["-fixtureCards", "2", "-fixtureTall"])
        openInbox(app)
        let h = app.windows.firstMatch.frame.height
        let w = app.windows.firstMatch.frame.width
        // Open the first card's Details so it is taller than the page.
        let details = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Details'")).firstMatch
        XCTAssertTrue(details.waitForExistence(timeout: 3), "no Details on the card")
        details.tap()
        sleep(1)
        let detailsY = details.frame.minY
        let mid = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w * 0.4, dy: h * 0.7))
        mid.press(forDuration: 0.05, thenDragTo: mid.withOffset(CGVector(dx: 0, dy: -h * 0.4)), withVelocity: .slow, thenHoldForDuration: 0.3)
        sleep(1)
        let scrolledBy = detailsY - details.frame.minY
        shot("scrolled-card-before-pull")
        XCTAssertGreaterThan(scrolledBy, 20, "the opened card did not scroll (test premise)")
        // A pull longer than the scroll: the card goes back to its top first, and the sheet stays.
        pullDown(app, from: h * 0.3, by: h * 0.3, velocity: .slow)
        sleep(1)
        shot("scrolled-card-after-pull")
        XCTAssertTrue(isOpen(app), "a drag that began scrolled dismissed the sheet (scrolled by \(scrolledBy))")
    }

    private func page(_ app: XCUIApplication, _ i: Int) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "inboxPage-\(i)").firstMatch
    }

    /// The white card hugs its content: a short card is shorter than the sheet's deck, a card with six choices is taller than
    /// a plain one, a pull from the aqua under a short card dismisses and a swipe there pages.
    func testCardsHugTheirContentAndPullAndSwipeWorkOnTheEmptyAqua() {
        continueAfterFailure = false
        let app = launch(["-fixtureCards", "5"])
        openInbox(app)
        let h = app.windows.firstMatch.frame.height
        let w = app.windows.firstMatch.frame.width
        let first = page(app, 0), choices = page(app, 4)
        XCTAssertTrue(first.waitForExistence(timeout: 3), "no page identifier")
        XCTAssertLessThan(first.frame.height, h * 0.8, "the first card fills the sheet (\(first.frame.height) of \(h))")
        if choices.exists { XCTAssertNotEqual(Int(choices.frame.height), Int(first.frame.height), "mixed heights: both cards are the same height") }
        shot("short-card")
        // Swipe from the aqua under the card.
        let under = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w * 0.8, dy: min(h * 0.93, first.frame.maxY + 40)))
        under.press(forDuration: 0.05, thenDragTo: under.withOffset(CGVector(dx: -w * 0.6, dy: 0)))
        sleep(1)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Card 2 of'")).firstMatch.waitForExistence(timeout: 3), "a swipe on the aqua did not page")
        shot("short-card-paged")
        // Pull down from the aqua under it.
        pullDown(app, from: min(h * 0.93, page(app, 1).frame.maxY + 40), by: h * 0.5, velocity: .fast)
        sleep(1)
        XCTAssertFalse(isOpen(app), "a pull from the aqua under a short card did not dismiss")
    }

    func testCloseButtonDismisses() {
        let app = launch()
        openInbox(app)
        app.buttons["Close the Inbox"].tap()
        sleep(1)
        XCTAssertFalse(isOpen(app))
        XCTAssertTrue(app.buttons["Supervisor"].firstMatch.isSelected)
    }

    func testNoCardsShowsAQuietSheet() {
        let app = launch(["-fixtureCards", "0"])
        openInbox(app)
        XCTAssertTrue(app.staticTexts["Nothing needs you right now."].waitForExistence(timeout: 3))
        shot("empty-inbox")
        let h = app.windows.firstMatch.frame.height
        pullDown(app, from: h * 0.4, by: h * 0.5, velocity: .fast)
        sleep(1)
        XCTAssertFalse(isOpen(app), "the empty sheet could not be pulled down")
    }

    func testOneCardHasNoPager() {
        let app = launch(["-fixtureCards", "1"])
        openInbox(app)
        XCTAssertFalse(app.buttons["Next card"].exists)
        shot("one-card-inbox")
    }

    func testFortyCardsLongTitlesAndManyChoices() {
        let app = launch(["-fixtureCards", "40"])
        openInbox(app)
        let next = app.buttons["Next card"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label == 'Card 1 of 40'")).firstMatch.exists)
        // Walk to the long title (4th) and the six-choice card (5th).
        for _ in 0..<3 { next.tap() }
        sleep(1)
        shot("forty-long-title")
        next.tap()
        sleep(1)
        shot("forty-many-choices")
        XCTAssertTrue(app.buttons["Close the Inbox"].isHittable, "the close button is out of reach")
    }

    /// The recording's script: slow enough to read on video.
    func testDemoOpenSwipeDismiss() {
        let app = launch()
        sleep(2)
        openInbox(app)
        sleep(2)
        let h = app.windows.firstMatch.frame.height
        let w = app.windows.firstMatch.frame.width
        for _ in 0..<2 {
            let card = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w * 0.8, dy: h * 0.4))
            card.press(forDuration: 0.05, thenDragTo: card.withOffset(CGVector(dx: -w * 0.6, dy: 0)), withVelocity: .slow, thenHoldForDuration: 0)
            sleep(2)
        }
        // A short pull that springs back, then a real one.
        pullDown(app, from: h * 0.25, by: h * 0.1, velocity: .slow)
        sleep(2)
        pullDown(app, from: h * 0.25, by: h * 0.45, velocity: .slow)
        sleep(3)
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
