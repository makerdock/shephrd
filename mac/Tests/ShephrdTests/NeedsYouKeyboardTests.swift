import AppKit
import XCTest
@testable import Shephrd

/// Keyboard control of the Needs-you field: the paging index (wrap and clamp), the key guard (⌥← / ⌥→ never taken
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

    private func act(_ key: UInt16, _ mods: NSEvent.ModifierFlags = [], text: Bool = false, engaged: Bool = false, key window: Bool = true) -> NeedsKeyboard.Action? {
        NeedsKeyboard.action(keyCode: key, modifiers: mods, textFocused: text, engaged: engaged, isKeyWindow: window)
    }

    func testOptionArrowsPage() {
        // Arrow keys arrive with .function and .numericPad set: still ⌥ alone.
        XCTAssertEqual(act(NeedsKeyboard.leftArrow, [.option, .function, .numericPad]), .previous)
        XCTAssertEqual(act(NeedsKeyboard.rightArrow, [.option]), .next)
    }

    func testOptionArrowsAreLeftToATextField() {
        XCTAssertNil(act(NeedsKeyboard.leftArrow, [.option], text: true))
        XCTAssertNil(act(NeedsKeyboard.rightArrow, [.option], text: true, engaged: true))
        XCTAssertNil(act(NeedsKeyboard.returnKey, text: true, engaged: true))
    }

    func testOnlyTheKeyWindowActs() {
        XCTAssertNil(act(NeedsKeyboard.rightArrow, [.option], key: false))
    }

    func testOtherModifiersAndPlainArrowsPass() {
        XCTAssertNil(act(NeedsKeyboard.rightArrow))
        XCTAssertNil(act(NeedsKeyboard.rightArrow, [.option, .shift]))
        XCTAssertNil(act(NeedsKeyboard.leftArrow, [.command]))
    }

    func testReturnAndEscOnlyWhileEngaged() {
        XCTAssertNil(act(NeedsKeyboard.returnKey))
        XCTAssertNil(act(NeedsKeyboard.escape))
        XCTAssertEqual(act(NeedsKeyboard.returnKey, engaged: true), .primary)
        XCTAssertEqual(act(NeedsKeyboard.enterKey, engaged: true), .primary)
        XCTAssertEqual(act(NeedsKeyboard.escape, engaged: true), .disengage)
        XCTAssertNil(act(NeedsKeyboard.returnKey, [.command], engaged: true))
    }

    @MainActor func testTextViewsAndTheTerminalCountAsTextFocus() {
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 200), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        XCTAssertFalse(NeedsKeyboard.isTextFocused(window))
        let text = NSTextView(frame: .init(x: 0, y: 0, width: 100, height: 20))
        window.contentView?.addSubview(text)
        window.makeFirstResponder(text)
        XCTAssertTrue(NeedsKeyboard.isTextFocused(window))
        let term = TerminalKeyCatcher.KeyView(frame: .init(x: 0, y: 0, width: 100, height: 20))
        window.contentView?.addSubview(term)
        window.makeFirstResponder(term)
        XCTAssertTrue(NeedsKeyboard.isTextFocused(window))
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
