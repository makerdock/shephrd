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
}
