import SwiftUI
import XCTest
@testable import Shephrd

/// The sidebar's Workspaces | Ideas tabs (`SidebarTabs`): the swipe recognizer, the remembered tab and the navigation
/// that switches it (⌘K, `shephrd://idea/…`), and, in a real off-screen window, that a swipe re-evaluates only the
/// pager and the switcher (never the pages) and that the sidebar settles to zero body evaluations when idle.
@MainActor
final class SidebarTabsTests: XCTestCase {
    private let suite = "dev.shephrd.test.sidebar-tabs"

    override func tearDown() {
        RenderProbe.enabled = false
        RenderProbe.reset()
        TestWindow.closeAll()
        UserDefaults.standard.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    private func prefs() -> UserDefaults {
        let p = UserDefaults(suiteName: suite)!
        p.removePersistentDomain(forName: suite)
        return p
    }

    private func demoStore(_ prefs: UserDefaults) -> AppStore {
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        return store
    }

    // MARK: - The swipe recognizer

    func testAHorizontalGestureIsClaimedAndFollowed() {
        var t = SidebarSwipeTracker()
        XCTAssertEqual(t.feed(dx: -3, dy: 0, began: true, ended: false, momentum: false), .pass, "not decided yet")
        XCTAssertEqual(t.feed(dx: -5, dy: 1, began: false, ended: false, momentum: false), .begin(dx: -8))
        XCTAssertEqual(t.feed(dx: -10, dy: 2, began: false, ended: false, momentum: false), .move(dx: -10))
        XCTAssertEqual(t.feed(dx: 0, dy: 0, began: false, ended: true, momentum: false), .end(velocity: -10))
        XCTAssertEqual(t.feed(dx: -4, dy: 0, began: false, ended: false, momentum: true), .swallow, "its momentum is ours")
    }

    func testAVerticalGestureIsLeftToTheListForItsWholeLength() {
        var t = SidebarSwipeTracker()
        XCTAssertEqual(t.feed(dx: 1, dy: 4, began: true, ended: false, momentum: false), .pass)
        XCTAssertEqual(t.feed(dx: 1, dy: 6, began: false, ended: false, momentum: false), .pass)
        XCTAssertEqual(t.phase, .rejected)
        // Later sideways drift in the same gesture still scrolls the list.
        XCTAssertEqual(t.feed(dx: -40, dy: 0, began: false, ended: false, momentum: false), .pass)
        XCTAssertEqual(t.feed(dx: 0, dy: 0, began: false, ended: true, momentum: false), .pass)
        XCTAssertEqual(t.feed(dx: 0, dy: 8, began: false, ended: false, momentum: true), .pass, "the list's momentum")
    }

    func testADiagonalGestureNeedsAClearHorizontalLead() {
        var t = SidebarSwipeTracker()
        _ = t.feed(dx: -5, dy: 4, began: true, ended: false, momentum: false)
        XCTAssertEqual(t.feed(dx: -2, dy: 2, began: false, ended: false, momentum: false), .pass, "7 vs 6 is not a swipe")
        XCTAssertEqual(t.phase, .rejected)
    }

    func testSettleNeedsAQuarterPageOrAFlick() {
        let w: CGFloat = 248
        XCTAssertEqual(SidebarSwipeTracker.settle(from: .workspaces, offset: -70, velocity: -1, width: w), .ideas)
        XCTAssertEqual(SidebarSwipeTracker.settle(from: .workspaces, offset: -40, velocity: -1, width: w), .workspaces, "springs back")
        XCTAssertEqual(SidebarSwipeTracker.settle(from: .workspaces, offset: -20, velocity: -9, width: w), .ideas, "a flick")
        XCTAssertEqual(SidebarSwipeTracker.settle(from: .workspaces, offset: 90, velocity: 9, width: w), .workspaces, "no tab left of the first")
        XCTAssertEqual(SidebarSwipeTracker.settle(from: .ideas, offset: 90, velocity: 0, width: w), .workspaces)
        XCTAssertEqual(SidebarSwipeTracker.resisted(100, on: .workspaces), 25, "damped past the first tab")
        XCTAssertEqual(SidebarSwipeTracker.resisted(-100, on: .workspaces), -100)
        XCTAssertEqual(SidebarSwipeTracker.resisted(-100, on: .ideas), -25, "damped past the last tab")
    }

    // MARK: - The tab and navigation

    func testTheTabIsRememberedAcrossLaunches() {
        let p = prefs()
        let store = demoStore(p)
        XCTAssertEqual(store.sidebarTab, .workspaces, "the default")
        store.showSidebarTab(.ideas)
        XCTAssertEqual(AppStore(demo: true, prefs: p).sidebarTab, .ideas, "a new launch opens on the last tab")
        store.showSidebarTab(.workspaces)
        XCTAssertEqual(AppStore(demo: true, prefs: p).sidebarTab, .workspaces)
    }

    func testNavigationSwitchesToTheTabThatListsIt() throws {
        let store = demoStore(prefs())
        store.openIdea(IdeaFixtures.reactionId)
        XCTAssertEqual(store.sidebarTab, .ideas, "an idea (⌘K, a card, New idea)")
        store.select(workspace: "wB")
        XCTAssertEqual(store.sidebarTab, .workspaces, "a Workspace")
        store.openIdea(IdeaFixtures.reactionId)
        let project = try XCTUnwrap(store.workspaces.first?.orchestrators.first)
        store.jump(to: project.id)
        XCTAssertEqual(store.sidebarTab, .workspaces, "a Project (⌘K, a notification)")
        store.openIdea(IdeaFixtures.reactionId)
        store.openWorkspaceAgent("wA")
        XCTAssertEqual(store.sidebarTab, .workspaces, "a Workspace agent")
    }

    func testAnIdeaLinkSwitchesToIdeas() {
        let store = demoStore(prefs())
        XCTAssertEqual(store.sidebarTab, .workspaces)
        _ = store.open(Links.idea(IdeaFixtures.reactionId))
        XCTAssertEqual(store.selectedIdeaId, IdeaFixtures.reactionId)
        XCTAssertEqual(store.sidebarTab, .ideas)
    }

    func testTheOverviewKeepsTheTab() {
        let store = demoStore(prefs())
        store.showSidebarTab(.ideas)
        store.openOverview()
        XCTAssertEqual(store.sidebarTab, .ideas, "Overview is pinned above both tabs")
    }

    func testAdjacentTabsForTheKeyboard() {
        let store = demoStore(prefs())
        XCTAssertNil(store.adjacentSidebarTab(-1))
        XCTAssertEqual(store.adjacentSidebarTab(1), .ideas)
        store.showSidebarTab(.ideas)
        XCTAssertEqual(store.adjacentSidebarTab(-1), .workspaces)
        XCTAssertNil(store.adjacentSidebarTab(1))
    }

    // MARK: - Rendering: a swipe is cheap, and idle settles

    private func settle(_ window: NSWindow, _ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private static let sidebarKeys = ["sidebarTabs", "sidebarPager", "sidebarTrack", "sidebarTabSwitcher", "sidebarWorkspacesPage", "sidebarIdeasPage"]

    private func assertIdle(_ window: NSWindow, _ label: String, file: StaticString = #filePath, line: UInt = #line) {
        RenderProbe.reset()
        settle(window, 1.0)
        let counts = RenderProbe.counts.filter { Self.sidebarKeys.contains($0.key) }
        XCTAssertEqual(counts, [:], "\(label): the sidebar kept re-evaluating while idle: \(counts)", file: file, line: line)
    }

    func testASwipeReevaluatesOnlyTheTrackAndTheSidebarSettlesWhenIdle() {
        let p = prefs()
        let store = demoStore(p)
        let layout = LayoutPrefs(defaults: p)
        let swipe = SidebarSwipe()
        RenderProbe.reset()
        RenderProbe.enabled = true
        let window = TestWindow.make(SidebarView(swipe: swipe).environment(store).environment(layout),
                                     size: NSSize(width: Theme.sidebarWidth, height: 800))
        settle(window, 0.6)
        XCTAssertGreaterThan(RenderProbe.counts["sidebarWorkspacesPage"] ?? 0, 0, "the Workspaces page rendered")
        XCTAssertGreaterThan(RenderProbe.counts["sidebarIdeasPage"] ?? 0, 0, "the Ideas page rendered (beside it)")
        assertIdle(window, "after the first render")

        // A swipe toward Ideas, 24 ticks: the track and the switcher's highlight follow; nothing else runs.
        RenderProbe.reset()
        for i in 1...24 {
            swipe.offset = -CGFloat(i) * 6
            settle(window, 0.016)
        }
        let drag = RenderProbe.counts
        XCTAssertEqual(drag["sidebarTabs", default: 0], 0, "a drag re-evaluated the tabs container: \(drag)")
        XCTAssertEqual(drag["sidebarWorkspacesPage", default: 0], 0, "a drag re-evaluated the Workspaces page: \(drag)")
        XCTAssertEqual(drag["sidebarIdeasPage", default: 0], 0, "a drag re-evaluated the Ideas page: \(drag)")
        XCTAssertEqual(drag["sidebarPager", default: 0], 0, "a drag re-evaluated the pager: \(drag)")
        XCTAssertLessThanOrEqual(drag["sidebarTrack", default: 0], 24, "the track, at most once per tick: \(drag)")
        XCTAssertLessThanOrEqual(drag["sidebarTabSwitcher", default: 0], 24, "the highlight, at most once per tick: \(drag)")

        // Let go: it settles on Ideas, a bounded number of passes, then stops.
        RenderProbe.reset()
        withAnimation(SidebarPager.settle) {
            swipe.offset = 0
            store.showSidebarTab(.ideas)
        }
        settle(window, 0.6)
        let release = RenderProbe.counts
        XCTAssertEqual(store.sidebarTab, .ideas)
        XCTAssertEqual(release["sidebarWorkspacesPage", default: 0], 0, "switching tabs re-evaluated the pages: \(release)")
        XCTAssertEqual(release["sidebarIdeasPage", default: 0], 0, "switching tabs re-evaluated the pages: \(release)")
        XCTAssertEqual(release["sidebarPager", default: 0], 0, "switching tabs re-evaluated the pager: \(release)")
        XCTAssertLessThanOrEqual(release["sidebarTrack", default: 0], 2, "the release: \(release)")
        assertIdle(window, "after the swipe settled")

        // The keyboard's switch (⌃⌘1) back: the same, and idle again after.
        RenderProbe.reset()
        store.showSidebarTab(.workspaces)
        settle(window, 0.6)
        XCTAssertLessThanOrEqual(RenderProbe.counts["sidebarTrack", default: 0], 2, "a keyboard switch: \(RenderProbe.counts)")
        assertIdle(window, "after a keyboard switch")
    }
}
