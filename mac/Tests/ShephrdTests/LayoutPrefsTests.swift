import XCTest
@testable import Shephrd

/// The floating shell's layout prefs (`LayoutPrefs`): defaults, persistence across a "relaunch" (a new instance on the
/// same defaults), and the side chat's width clamp. A scratch suite per test, never the app's defaults.
@MainActor
final class LayoutPrefsTests: XCTestCase {
    private var suite = ""
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suite = "dev.shephrd.tests.layout.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
    }

    func testDefaultsOnFirstLaunch() {
        let prefs = LayoutPrefs(defaults: defaults)
        XCTAssertFalse(prefs.sidebarCollapsed)
        XCTAssertFalse(prefs.sideChatOpen)
        XCTAssertEqual(prefs.sideChatWidth, LayoutPrefs.defaultSideChatWidth)
    }

    func testTakeoverDetailIsClosedByDefaultAndSurvivesRelaunch() {
        let prefs = LayoutPrefs(defaults: defaults)
        XCTAssertFalse(prefs.takeoverDetailOpen)
        prefs.toggleTakeoverDetail()
        XCTAssertTrue(LayoutPrefs(defaults: defaults).takeoverDetailOpen)
        prefs.toggleTakeoverDetail()
        XCTAssertFalse(LayoutPrefs(defaults: defaults).takeoverDetailOpen)
        // Kept apart from the chat layout's own column pref.
        XCTAssertFalse(defaults.bool(forKey: "layout.project.detailHidden"))
    }

    func testStateSurvivesRelaunch() {
        let prefs = LayoutPrefs(defaults: defaults)
        prefs.toggleSidebar()
        prefs.toggleSideChat()
        prefs.sideChatWidth = 444
        let relaunched = LayoutPrefs(defaults: defaults)
        XCTAssertTrue(relaunched.sidebarCollapsed)
        XCTAssertTrue(relaunched.sideChatOpen)
        XCTAssertEqual(relaunched.sideChatWidth, 444)
    }

    func testToggleAndShow() {
        let prefs = LayoutPrefs(defaults: defaults)
        prefs.showSideChat()
        XCTAssertTrue(prefs.sideChatOpen)
        prefs.showSideChat()
        XCTAssertTrue(prefs.sideChatOpen, "show never closes")
        prefs.toggleSideChat()
        XCTAssertFalse(prefs.sideChatOpen)
        prefs.toggleSidebar()
        prefs.toggleSidebar()
        XCTAssertFalse(prefs.sidebarCollapsed)
    }

    func testWidthIsClampedWhenSetAndWhenRead() {
        let prefs = LayoutPrefs(defaults: defaults)
        prefs.sideChatWidth = 100
        XCTAssertEqual(prefs.sideChatWidth, LayoutPrefs.sideChatRange.lowerBound)
        prefs.sideChatWidth = 2000
        XCTAssertEqual(prefs.sideChatWidth, LayoutPrefs.sideChatRange.upperBound)
        XCTAssertEqual(LayoutPrefs(defaults: defaults).sideChatWidth, LayoutPrefs.sideChatRange.upperBound)
        // A value written outside the range (an older build, a hand edit) is clamped on read.
        defaults.set(9999.0, forKey: LayoutPrefs.sideChatWidthKey)
        XCTAssertEqual(LayoutPrefs(defaults: defaults).sideChatWidth, LayoutPrefs.sideChatRange.upperBound)
    }

    // MARK: - Needs you (#177)

    func testNeedsYouIsExpandedOnFirstLaunchAndKeptAcrossRelaunch() {
        let prefs = LayoutPrefs(defaults: defaults)
        XCTAssertFalse(prefs.needsYouCollapsed)
        prefs.toggleNeedsYou()
        XCTAssertTrue(LayoutPrefs(defaults: defaults).needsYouCollapsed)
        prefs.showNeedsYou()
        XCTAssertFalse(prefs.needsYouCollapsed)
        prefs.showNeedsYou()
        XCTAssertFalse(prefs.needsYouCollapsed, "show never collapses")
        XCTAssertFalse(LayoutPrefs(defaults: defaults).needsYouCollapsed)
    }

    func testNeedsYouDockReflowsOrFloats() {
        let slot = NeedsYouDockLayout.slot
        // Wide: the page loses the panel's slot.
        XCTAssertFalse(NeedsYouDockLayout.floats(total: 900))
        XCTAssertEqual(NeedsYouDockLayout.pageWidth(total: 900, collapsed: false), 900 - slot)
        // Collapsed: the page keeps all of it.
        XCTAssertEqual(NeedsYouDockLayout.pageWidth(total: 900, collapsed: true), 900)
        // Too narrow for both: the expanded panel floats over the page, which keeps its width.
        let narrow = NeedsYouDockLayout.minPage + slot - 1
        XCTAssertTrue(NeedsYouDockLayout.floats(total: narrow))
        XCTAssertEqual(NeedsYouDockLayout.pageWidth(total: narrow, collapsed: false), narrow)
        // Floating over a chat: the panel's height leaves the measured composer uncovered at the bottom edge.
        XCTAssertEqual(NeedsYouDockLayout.floatingMaxHeight(totalHeight: 760, bottomClearance: 96), 760 - 96 - 2 * Theme.panelInset)
        XCTAssertEqual(NeedsYouDockLayout.floatingMaxHeight(totalHeight: 80, bottomClearance: 96), 0)
        // The default window (1440) with the sidebar and the side chat open still fits both side by side.
        let page: CGFloat = 1440 - (Theme.sidebarWidth + 2 * Theme.panelInset) - (LayoutPrefs.defaultSideChatWidth + 2 * Theme.panelInset)
        XCTAssertFalse(NeedsYouDockLayout.floats(total: page), "content | Needs you | side chat at 1440")
    }

    func testTheLeftAndRightChatWidthsAreSeparateAndPersist() {
        let suite = "dev.shephrd.test.layout-sides"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defer { defaults.removePersistentDomain(forName: suite) }
        let prefs = LayoutPrefs(defaults: defaults)
        XCTAssertEqual(prefs.sideChatWidth(on: .leading), LayoutPrefs.defaultSideChatWidth)
        prefs.setSideChatWidth(480, on: .leading)
        XCTAssertEqual(prefs.sideChatWidth(on: .trailing), LayoutPrefs.defaultSideChatWidth, "the right one did not move")
        prefs.setSideChatWidth(330, on: .trailing)
        let relaunched = LayoutPrefs(defaults: defaults)
        XCTAssertEqual(relaunched.sideChatWidth(on: .leading), 480)
        XCTAssertEqual(relaunched.sideChatWidth(on: .trailing), 330)
        prefs.setSideChatWidth(5000, on: .leading)
        XCTAssertEqual(prefs.sideChatWidth(on: .leading), LayoutPrefs.sideChatRange.upperBound)
    }
}
