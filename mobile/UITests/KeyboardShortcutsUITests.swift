import XCTest

/// The hardware-keyboard shortcuts end to end, on the `-homeFixture` home (no server): real key events through
/// `typeKey`, which the Simulator app's own menu can't swallow. Run: `xcodebuild test -scheme ShephrdMobile` with an
/// iPhone or iPad simulator destination. With `TEST_RUNNER_SHOTS_DIR=<dir>` it also writes a PNG per step there.
///
/// What XCUITest can't send on iOS (measured with a log in `KeyRouter.fire`): esc, and Return or ⇧Return through
/// `typeKey` (Return goes as `typeText("\n")`, which a focused field takes as a hardware Return). Those keys are checked
/// by hand on a keyboard. The first key after launch is lost, and now and then another, so `setUp` spends one and
/// `press` retries a key until its screen shows.
final class KeyboardShortcutsUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        // Start on the Overview whatever an earlier run left selected.
        app.launchArguments = ["-homeFixture", "-selectedWorkspace", "__overview__"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Overview"].waitForExistence(timeout: 10))
        // The first key after launch is lost while XCUITest attaches its keyboard (measured): spend it on one that
        // does nothing here.
        app.typeKey("j", modifierFlags: .command)
        sleep(1)
    }

    func testJumpSheet() {
        XCTAssertTrue(app.staticTexts["Overview"].waitForExistence(timeout: 10))
        sleep(2)
        shot("launch")
        press("k", .command, until: app.navigationBars["Jump to"])
        shot("jump-empty")
        // The keys it lists under the results (an iPhone has no ⌘-hold overlay).
        let keys = app.staticTexts["Keyboard"].firstMatch
        for _ in 0..<4 where !keys.isHittable { app.swipeUp() }
        shot("jump-keys")
        app.typeText("lev")
        XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS 'levels editor'")).firstMatch.waitForExistence(timeout: 5))
        shot("jump-lev")
        // ↓ then Return: the second row, "level up the quickstart" in atlas-docs, opens on its project's page.
        app.typeKey(XCUIKeyboardKey.downArrow.rawValue, modifierFlags: [])
        shot("jump-lev-down")
        app.typeText("\n")
        waitGone(app.navigationBars["Jump to"])
        // The Session's plan, pushed on its project's page.
        XCTAssertTrue(app.navigationBars["level up the quickstart"].waitForExistence(timeout: 5))
        shot("jump-picked-session")
    }

    func testPagesAndTabs() {
        XCTAssertTrue(app.staticTexts["Overview"].waitForExistence(timeout: 10))
        // ⌘↓: the Overview → the first project.
        press(XCUIKeyboardKey.downArrow.rawValue, .command, until: app.navigationBars.staticTexts["orbit-web"].firstMatch)
        // Back to the Chat tab whatever an earlier run left (an end of the list does nothing).
        app.typeKey(XCUIKeyboardKey.leftArrow.rawValue, modifierFlags: .command)
        app.typeKey(XCUIKeyboardKey.leftArrow.rawValue, modifierFlags: .command)
        shot("page-orbit-web-chat")
        // ⌘→: Chat → Todo. Every built pager page has its own Todo tab, so look at the one on screen, not a
        // neighbour's; and a key can be dropped (see the header), so press again before calling it a bug.
        attachTree("tabs-before-cmd-right")
        var todoSelected = false
        for _ in 0..<3 where !todoSelected {
            app.typeKey(XCUIKeyboardKey.rightArrow.rawValue, modifierFlags: .command)
            for _ in 0..<6 where !todoSelected {
                usleep(500_000)
                todoSelected = onScreenTodoTab()?.isSelected ?? false
            }
        }
        attachTree("tabs-after-cmd-right")
        XCTAssertTrue(todoSelected, "⌘→ should select Todo (three presses)")
        shot("page-orbit-web-todo")
        app.typeKey(XCUIKeyboardKey.leftArrow.rawValue, modifierFlags: .command)
        // ⌥⌘↓: the next project, ledger-api.
        press(XCUIKeyboardKey.downArrow.rawValue, [.command, .option], until: app.navigationBars.staticTexts["ledger-api"].firstMatch)
        shot("page-ledger-api")
    }

    func testNeedsYouAndSettings() {
        XCTAssertTrue(app.staticTexts["Overview"].waitForExistence(timeout: 10))
        press("n", [.command, .option], until: app.navigationBars["Inbox"])
        shot("needs-you")
        app.navigationBars["Inbox"].buttons["Done"].tap()
        waitGone(app.navigationBars["Inbox"])
        press("f", .command, until: app.navigationBars["All projects"])
        sleep(1)
        shot("search-open")
        app.typeText("pix")
        sleep(1)
        shot("search-pix")
    }

    func testComposerKeys() {
        press(XCUIKeyboardKey.downArrow.rawValue, .command, until: app.navigationBars.staticTexts["orbit-web"].firstMatch)
        // Chat tab (an earlier run may have left Todo).
        app.typeKey(XCUIKeyboardKey.leftArrow.rawValue, modifierFlags: .command)
        app.typeKey(XCUIKeyboardKey.leftArrow.rawValue, modifierFlags: .command)
        let field = composerField()
        XCTAssertTrue(field.waitForExistence(timeout: 5), "no hittable composer on screen")
        attachTree("composer-before-tap")
        XCTAssertTrue(field.isHittable, "the composer must be on screen and reachable")
        field.tap()
        field.typeText("draft")
        shot("composer-typing")
        // Real-bug check: with the keyboard up the composer must sit above it, not behind it.
        let keyboard = app.keyboards.firstMatch
        if keyboard.waitForExistence(timeout: 3) {
            XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY + 1, "the composer is behind the keyboard")
        }
        // With text in the composer, ⌘↓ stays the text field's; ⌥⌘↓ moves to the next project.
        app.typeKey(XCUIKeyboardKey.downArrow.rawValue, modifierFlags: .command)
        sleep(1)
        XCTAssertEqual(field.value as? String, "draft", "the composer keeps its text and focus")
        XCTAssertTrue(app.navigationBars.staticTexts["orbit-web"].firstMatch.exists, "⌘↓ must not page while typing")
        app.typeKey(XCUIKeyboardKey.downArrow.rawValue, modifierFlags: [.command, .option])
        XCTAssertTrue(app.navigationBars.staticTexts["ledger-api"].firstMatch.waitForExistence(timeout: 5))
        shot("composer-opt-cmd-down")
        // Empty the draft again. It is kept across relaunches (`ComposerDrafts`), and a project with text in its
        // composer unbinds the plain ⌘-arrows: left behind, it made the next launch's ⌘→ in `testPagesAndTabs` do
        // nothing (measured with a log in `stepTab`: the key never reached the router).
        app.typeKey(XCUIKeyboardKey.upArrow.rawValue, modifierFlags: [.command, .option])
        XCTAssertTrue(app.navigationBars.staticTexts["orbit-web"].firstMatch.waitForExistence(timeout: 5))
        let back = composerField()
        XCTAssertEqual(back.value as? String, "draft")
        back.tap()
        back.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 5))
        XCTAssertNotEqual(back.value as? String, "draft", "the draft must be cleared for the next test")
        sleep(1)  // it is written to defaults after a short delay
    }

    /// The composer of the page on screen. Every built pager page has one (`composer.field`), so a positional
    /// `firstMatch` can be a neighbour's, off screen: take the hittable one, the lowest if several.
    private func composerField() -> XCUIElement {
        for _ in 0..<10 {
            for query in [app.textViews, app.textFields] {
                let hittable = query.matching(identifier: "composer.field").allElementsBoundByIndex.filter(\.isHittable)
                if let best = hittable.max(by: { $0.frame.maxY < $1.frame.maxY }) { return best }
            }
            usleep(500_000)
        }
        return app.textFields["composer.field"].firstMatch
    }

    /// The Todo tab of the page on screen (the pager builds neighbours' tabs too, off to the side): the one whose
    /// centre is inside the window. Not `isHittable`, which the tab strip reports false for.
    private func onScreenTodoTab() -> XCUIElement? {
        let window = app.windows.firstMatch.frame
        let query = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Todo'"))
        return query.allElementsBoundByIndex.first { window.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }
    }

    private func attachTree(_ name: String) {
        let a = XCTAttachment(string: app.debugDescription)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    /// iPad: hold ⌘ for the system's shortcut overlay (or menu) listing the app's keys.
    func testCommandHoldOverlay() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad only") }
        XCTAssertTrue(app.staticTexts["Overview"].waitForExistence(timeout: 10))
        XCUIElement.perform(withKeyModifiers: .command) {
            sleep(3)
            shot("ipad-command-hold")
        }
    }

    /// Presses a key until `element` shows (at most three times): XCUITest sometimes drops a key event.
    private func press(_ key: String, _ modifiers: XCUIElement.KeyModifierFlags, until element: XCUIElement,
                       file: StaticString = #filePath, line: UInt = #line) {
        for _ in 0..<3 {
            app.typeKey(key, modifierFlags: modifiers)
            if element.waitForExistence(timeout: 3) { return }
        }
        XCTFail("\(key) didn't bring up \(element)", file: file, line: line)
    }

    private func waitGone(_ element: XCUIElement, timeout: TimeInterval = 5) {
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: element)
        wait(for: [gone], timeout: timeout)
    }

    private func shot(_ name: String) {
        let png = XCUIScreen.main.screenshot().pngRepresentation
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["SHOTS_DIR"] {
            let device = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
            try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(device)-\(name).png"))
        }
    }
}
