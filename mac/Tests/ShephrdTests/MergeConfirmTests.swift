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
