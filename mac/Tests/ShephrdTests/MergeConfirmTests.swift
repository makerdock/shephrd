import XCTest
@testable import Shephrd

/// The inline merge confirm (`MergeControl`): what each card shows, and the store's merge progress (`AppStore.merge`).
final class MergeConfirmTests: XCTestCase {
    // MARK: MergeControlPhase.of

    func testIdleUntilArmed() {
        XCTAssertEqual(MergeControlPhase.of(armed: false, progress: nil), .idle)
        XCTAssertEqual(MergeControlPhase.of(armed: true, progress: nil), .confirming)
    }

    func testProgressWinsOverTheArmedFlag() {
        XCTAssertEqual(MergeControlPhase.of(armed: true, progress: .merging), .merging)
        XCTAssertEqual(MergeControlPhase.of(armed: false, progress: .merged), .merged)
        XCTAssertEqual(MergeControlPhase.of(armed: true, progress: .merged), .merged)
    }

    func testAFailureShowsUntilRetryArmsItAgain() {
        XCTAssertEqual(MergeControlPhase.of(armed: false, progress: .failed("nope")), .failed("nope"))
        // Retry asks for the second click again rather than merging straight away.
        XCTAssertEqual(MergeControlPhase.of(armed: true, progress: .failed("nope")), .confirming)
    }

    func testRevertsAfterAboutFiveSeconds() {
        XCTAssertEqual(MergeControlPhase.autoRevert, .seconds(5))
    }

    func testConfirmIsTheRightMostButton() {
        // macOS convention: the primary action goes last, so the row reads "Squash-merge #n? [×] [Confirm]".
        XCTAssertEqual(MergeConfirmButton.order, [.cancel, .confirm])
        XCTAssertEqual(Set(MergeConfirmButton.order), Set(MergeConfirmButton.allCases))
    }

    // MARK: MergeButtonState.of (PR status -> what the card's merge slot shows)

    private func state(pr: Bool = true, canMerge: Bool = false, settled: Bool = false, blocker: String? = nil, infra: Bool = false) -> MergeButtonState {
        MergeButtonState.of(hasPR: pr, canMerge: canMerge, settled: settled, blocker: blocker, infra: infra)
    }

    func testMergeableAndGreenIsReady() {
        XCTAssertEqual(state(canMerge: true), .ready)
    }

    func testEveryBlockerSaysWhyInOneLine() {
        XCTAssertEqual(state(blocker: "checks failing"), .blocked(reason: "Checks failing"))
        XCTAssertEqual(state(blocker: "conflicts"), .blocked(reason: "Has conflicts"))
        XCTAssertEqual(state(blocker: "draft"), .blocked(reason: "Draft"))
        XCTAssertEqual(state(blocker: "other repo"), .blocked(reason: "Other repo"))
        // A word this build doesn't know still shows, capitalised, rather than hiding the reason.
        XCTAssertEqual(state(blocker: "frozen"), .blocked(reason: "Frozen"))
    }

    func testInfraOnlyOffersMergeAnywayForFailingChecks() {
        if case .blockedInfra = state(blocker: "checks failing", infra: true) {} else { XCTFail("expected blockedInfra") }
        // The infra hint never rescues conflicts or a draft.
        XCTAssertEqual(state(blocker: "conflicts", infra: true), .blocked(reason: "Has conflicts"))
        XCTAssertEqual(state(blocker: "draft", infra: true), .blocked(reason: "Draft"))
    }

    func testSettledAndNoPRAndNoReason() {
        XCTAssertEqual(state(settled: true, blocker: "merged"), .settled)
        XCTAssertEqual(state(pr: false, canMerge: true), .hidden)
        XCTAssertEqual(state(blocker: nil), .hidden)
        XCTAssertEqual(state(blocker: ""), .hidden)
    }

    func testTheScreenshotCardIsBlockedOnChecks() throws {
        let json = """
        {"id": "pr:u", "workspaceId": "w1", "kind": "pr", "title": "t", "summary": "", "at": 1, "orchestratorId": null, "paneId": null,
         "requestId": null, "mergeBlocker": "checks failing", "options": [], "actions": ["open", "dismiss"],
         "pr": {"url": "https://github.com/o/r/pull/10", "number": 10, "title": "x", "checks": "failing", "state": "open"}}
        """
        var item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.mergeButtonState, .blocked(reason: "Checks failing"))
        item.mergeInfra = true
        XCTAssertEqual(item.mergeButtonState, .blockedInfra(reason: "Checks didn't run (Actions)"))
    }

    // MARK: AppStore.merge (demo)

    @MainActor
    private func demoStore() throws -> (AppStore, AttentionItem) {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let item = try XCTUnwrap(store.attentionItems("wA").first { $0.kind == .pr && $0.actions.contains("merge") })
        return (store, item)
    }

    @MainActor
    func testTheKeyIsThePRURLSoBothCardsShareIt() throws {
        let (_, item) = try demoStore()
        XCTAssertEqual(AppStore.mergeKey(item), item.pr?.url)
    }

    @MainActor
    func testMergeShowsProgressThenMergedThenDropsTheCard() async throws {
        let (store, item) = try demoStore()
        let key = AppStore.mergeKey(item)
        XCTAssertNil(store.mergeProgress[key])
        store.merge(item)
        XCTAssertEqual(store.mergeProgress[key], .merging)
        try await Task.sleep(for: .milliseconds(1200))
        XCTAssertEqual(store.mergeProgress[key], .merged)
        XCTAssertEqual(store.prStatus[key]?.state, "merged")
        // The merged card stays up with its ✓ for a moment before the list drops it.
        XCTAssertTrue(store.attentionItems("wA").contains(item))
        try await Task.sleep(for: .milliseconds(1700))
        XCTAssertFalse(store.attentionItems("wA").contains(item))
    }

    @MainActor
    func testASecondMergeWhileOneIsRunningIsIgnored() throws {
        let (store, item) = try demoStore()
        store.merge(item)
        store.merge(item)
        XCTAssertEqual(store.mergeProgress[AppStore.mergeKey(item)], .merging)
    }
}
