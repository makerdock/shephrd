import AppKit
import XCTest
@testable import Shephrd

/// Keyboard control of the Needs-you field: the paging index (wrap and clamp), the key guard (arrows never taken
/// from a focused text field or another window; Return / Esc only while the ring shows) and what Return chooses.
final class NeedsYouKeyboardTests: XCTestCase {
    // MARK: Index

    func testStepWrapsAtBothEnds() {
        XCTAssertEqual(NeedsKeyboard.step(from: 0, by: -1, count: 4), 3)
        XCTAssertEqual(NeedsKeyboard.step(from: 3, by: 1, count: 4), 0)
        XCTAssertEqual(NeedsKeyboard.step(from: 1, by: 1, count: 4), 2)
        XCTAssertEqual(NeedsKeyboard.step(from: 0, by: 1, count: 1), 0)
    }

    func testStepClampsAStaleIndexFirst() {
        // The current card went and the index points past the end: it counts from the last card.
        XCTAssertEqual(NeedsKeyboard.step(from: 7, by: 1, count: 3), 0)
        XCTAssertEqual(NeedsKeyboard.step(from: 7, by: -1, count: 3), 1)
        XCTAssertEqual(NeedsKeyboard.step(from: -2, by: 1, count: 3), 1)
    }

    func testStepWithNoCardsIsNil() {
        XCTAssertNil(NeedsKeyboard.step(from: 0, by: 1, count: 0))
    }

    // MARK: Settling on the current card (by id)

    private let abc = ["a", "b", "c", "d"]

    func testACardArrivingBeforeTheCurrentOneKeepsIt() {
        XCTAssertEqual(NeedsKeyboard.settle(current: "c", before: abc, after: ["new"] + abc), "c")
    }

    func testACardArrivingAfterTheCurrentOneKeepsIt() {
        XCTAssertEqual(NeedsKeyboard.settle(current: "b", before: abc, after: abc + ["new"]), "b")
    }

    func testNothingPinnedKeepsTheFirstOneFirst() {
        XCTAssertEqual(NeedsKeyboard.settle(current: nil, before: abc, after: ["new"] + abc), "a")
        XCTAssertEqual(NeedsKeyboard.settle(current: nil, before: [], after: ["x", "y"]), "x")
    }

    func testAnotherCardGoingKeepsTheCurrentOne() {
        XCTAssertEqual(NeedsKeyboard.settle(current: "c", before: abc, after: ["a", "c", "d"]), "c")
        XCTAssertEqual(NeedsKeyboard.settle(current: "c", before: abc, after: ["a", "b", "c"]), "c")
    }

    func testTheCurrentOneGoingMovesToTheNextThenThePrevious() {
        XCTAssertEqual(NeedsKeyboard.settle(current: "b", before: abc, after: ["a", "c", "d"]), "c")
        XCTAssertEqual(NeedsKeyboard.settle(current: "d", before: abc, after: ["a", "b", "c"]), "c")
        XCTAssertEqual(NeedsKeyboard.settle(current: "a", before: abc, after: ["b", "c", "d"]), "b")
    }

    func testTheNextSurvivingCardWinsWhenSeveralGo() {
        XCTAssertEqual(NeedsKeyboard.settle(current: "b", before: abc, after: ["a", "d"]), "d")
        XCTAssertEqual(NeedsKeyboard.settle(current: "c", before: abc, after: ["a", "b"]), "b")
    }

    func testNoCardsLeftIsNil() {
        XCTAssertNil(NeedsKeyboard.settle(current: "a", before: ["a"], after: []))
    }

    // MARK: Focus guard

    private func act(_ key: UInt16, _ mods: NSEvent.ModifierFlags = [], focus: NeedsKeyboard.Focus = .idle, engaged: Bool = false, key window: Bool = true) -> NeedsKeyboard.Action? {
        NeedsKeyboard.action(keyCode: key, modifiers: mods, focus: focus, engaged: engaged, isKeyWindow: window)
    }

    func testPlainArrowsPageWithNothingFocused() {
        XCTAssertEqual(act(NeedsKeyboard.leftArrow), .previous)
        XCTAssertEqual(act(NeedsKeyboard.upArrow), .previous)
        XCTAssertEqual(act(NeedsKeyboard.rightArrow, [.function, .numericPad]), .next)
        XCTAssertEqual(act(NeedsKeyboard.downArrow), .next)
    }

    func testAnEmptyComposerDoesNotBlockTheArrows() {
        // The bug: the composer holds focus almost always, and every arrow was refused while it did.
        for mods: NSEvent.ModifierFlags in [[], [.option]] {
            XCTAssertEqual(act(NeedsKeyboard.leftArrow, mods, focus: .emptyComposer), .previous)
            XCTAssertEqual(act(NeedsKeyboard.rightArrow, mods, focus: .emptyComposer), .next)
            XCTAssertEqual(act(NeedsKeyboard.upArrow, mods, focus: .emptyComposer), .previous)
            XCTAssertEqual(act(NeedsKeyboard.downArrow, mods, focus: .emptyComposer), .next)
        }
    }

    func testOptionArrowsPage() {
        // Arrow keys arrive with .function and .numericPad set: still ⌥ alone.
        XCTAssertEqual(act(NeedsKeyboard.leftArrow, [.option, .function, .numericPad]), .previous)
        XCTAssertEqual(act(NeedsKeyboard.rightArrow, [.option]), .next)
    }

    func testListsAndControlsKeepPlainArrows() {
        XCTAssertNil(act(NeedsKeyboard.downArrow, focus: .control))
        XCTAssertNil(act(NeedsKeyboard.leftArrow, focus: .control))
        XCTAssertEqual(act(NeedsKeyboard.rightArrow, [.option], focus: .control), .next)
    }

    func testTextKeepsEveryArrow() {
        for key in [NeedsKeyboard.leftArrow, NeedsKeyboard.rightArrow, NeedsKeyboard.upArrow, NeedsKeyboard.downArrow] {
            XCTAssertNil(act(key, focus: .text))
            XCTAssertNil(act(key, [.option], focus: .text, engaged: true))
        }
        XCTAssertNil(act(NeedsKeyboard.returnKey, focus: .text, engaged: true))
    }

    func testOnlyTheKeyWindowActs() {
        XCTAssertNil(act(NeedsKeyboard.rightArrow, [.option], key: false))
    }

    func testOtherModifiersPass() {
        XCTAssertNil(act(NeedsKeyboard.rightArrow, [.option, .shift]))
        XCTAssertNil(act(NeedsKeyboard.leftArrow, [.command]))
        XCTAssertNil(act(NeedsKeyboard.leftArrow, [.shift]))
    }

    func testReturnAndEscOnlyWhileEngaged() {
        XCTAssertNil(act(NeedsKeyboard.returnKey))
        XCTAssertNil(act(NeedsKeyboard.escape))
        XCTAssertEqual(act(NeedsKeyboard.returnKey, engaged: true), .primary)
        XCTAssertEqual(act(NeedsKeyboard.enterKey, engaged: true), .primary)
        XCTAssertEqual(act(NeedsKeyboard.escape, engaged: true), .disengage)
        XCTAssertNil(act(NeedsKeyboard.returnKey, [.command], engaged: true))
    }

    func testReturnAndEscStayTheComposersEvenWhenEmpty() {
        XCTAssertNil(act(NeedsKeyboard.returnKey, focus: .emptyComposer, engaged: true))
        XCTAssertNil(act(NeedsKeyboard.escape, focus: .emptyComposer, engaged: true))
    }

    @MainActor func testFocusKinds() {
        let window = TestWindow.make(host: NSView(), size: NSSize(width: 200, height: 200))
        defer { TestWindow.closeAll() }
        XCTAssertEqual(NeedsKeyboard.focus(window, composerFocused: false), .idle)
        let text = NSTextView(frame: .init(x: 0, y: 0, width: 100, height: 20))
        window.contentView?.addSubview(text)
        window.makeFirstResponder(text)
        XCTAssertEqual(NeedsKeyboard.focus(window, composerFocused: false), .text, "another text field")
        XCTAssertEqual(NeedsKeyboard.focus(window, composerFocused: true), .emptyComposer)
        text.string = "hi"
        XCTAssertEqual(NeedsKeyboard.focus(window, composerFocused: true), .text, "composer with text")
        let term = TerminalKeyCatcher.KeyView(frame: .init(x: 0, y: 0, width: 100, height: 20))
        window.contentView?.addSubview(term)
        window.makeFirstResponder(term)
        XCTAssertEqual(NeedsKeyboard.focus(window, composerFocused: true), .text)
        let table = NSTableView(frame: .init(x: 0, y: 0, width: 100, height: 20))
        // A table without a column refuses focus.
        table.addTableColumn(NSTableColumn(identifier: .init("name")))
        window.contentView?.addSubview(table)
        window.makeFirstResponder(table)
        XCTAssertEqual(NeedsKeyboard.focus(window, composerFocused: false), .control)
    }

    /// The image viewer's own ← → (its scroll view, or the empty composer while the image loads, has focus) must reach it.
    @MainActor func testTheImageViewerCoversTheCards() {
        let store = AppStore(demo: true)
        XCTAssertFalse(store.coversNeedsYou)
        store.mediaViewer = ChatMediaViewerState(items: [], index: 0)
        XCTAssertTrue(store.coversNeedsYou)
        store.mediaViewer = nil
        XCTAssertFalse(store.coversNeedsYou)
    }

    // MARK: Return's choice

    private func item(kind: AttentionKind, options: [PromptOption] = [], actions: [String] = []) -> AttentionItem {
        AttentionItem(id: "c1", workspaceId: "wA", kind: kind, title: "t", summary: "s", at: 1,
                      orchestratorId: nil, paneId: "p1", requestId: nil, pr: nil, options: options, actions: actions)
    }

    func testRecommendedOptionIsTheChoice() {
        let opts = [PromptOption(key: "a", label: "Postgres"), PromptOption(key: "b", label: "SQLite (Recommended)")]
        XCTAssertEqual(CardPrimary.of(item(kind: .approval, options: opts), canOpen: true), .option(1))
    }

    func testNoRecommendationMeansNoChoice() {
        let opts = [PromptOption(key: "a", label: "Postgres"), PromptOption(key: "b", label: "SQLite")]
        XCTAssertNil(CardPrimary.of(item(kind: .blocked, options: opts), canOpen: true))
    }

    func testDoneCardOpensOnlyWhenItCan() {
        XCTAssertEqual(CardPrimary.of(item(kind: .done), canOpen: true), .open)
        XCTAssertNil(CardPrimary.of(item(kind: .done), canOpen: false))
    }
}
