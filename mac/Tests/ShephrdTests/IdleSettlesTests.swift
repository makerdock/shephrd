import SwiftUI
import XCTest
@testable import Shephrd

/// The CPU loop after #180/#181: /Applications/Shephrd.app sat at ~100% CPU with nothing changing. A `sample` of it ran no
/// app code at all, only SwiftUI layout: every pass, the `HStack` in `NeedsYouDock` probed the page (`maxWidth: .infinity`)
/// at 0 and infinite width, so the Workspace header's `ViewThatFits` rebuilt the candidate it wasn't showing (three
/// buttons with hover, tooltips and a popover each), and the chat's lazy transcript re-measured its rows and asked for
/// another update. The page now gets its width as a number (`NeedsYouDockLayout.pageWidth`, `ChatDetailLayout.chatWidth`).
///
/// Off-screen windows (`TestWindow`) are occluded, so they don't run the display cycle that kept the loop going: these
/// tests pin what fed it instead. A relayout of the window must not rebuild the header's buttons, and an idle window
/// (side chat open or not, Needs you collapsed or not, `load` events arriving) re-evaluates nothing after the first second.
@MainActor
final class IdleSettlesTests: XCTestCase {
    private let suite = "dev.shephrd.test.idle-settles"

    override func tearDown() {
        RenderProbe.enabled = false
        RenderProbe.reset()
        TestWindow.closeAll()
        UserDefaults.standard.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    private func setUp(width: CGFloat, configure: (AppStore, LayoutPrefs) -> Void = { _, _ in }) -> (AppStore, TestWindow) {
        let p = UserDefaults(suiteName: suite)!
        p.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: p)
        DemoData.load(into: store)
        store.connection = .demo
        store.select(tab: .workspaceAgent)
        let layout = LayoutPrefs(defaults: p)
        configure(store, layout)
        RenderProbe.reset()
        RenderProbe.enabled = true
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: width, height: 871))
        settle(1.0)
        return (store, window)
    }

    private func settle(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    /// Resizes the window by a point and back, `n` times, laying it out each time: a full relayout of the page.
    private func relayout(_ window: NSWindow, width: CGFloat, times n: Int) {
        for i in 0..<n {
            window.setContentSize(NSSize(width: width + CGFloat(i % 2), height: 871))
            window.contentView?.layoutSubtreeIfNeeded()
            settle(0.03)
        }
    }

    // MARK: - A relayout doesn't rebuild the header

    /// Wide enough for the full labels: the icon-only candidate is never built, at open or on a relayout.
    /// Before the fix: built 15 times at open and once per relayout.
    func testARelayoutDoesNotRebuildTheWorkspaceHeaderButtons() {
        let (_, window) = setUp(width: 1440)
        let opened = RenderProbe.counts
        XCTAssertEqual(opened["workspaceHeaderActions.full"], 1, "the header shows its buttons once: \(opened)")
        XCTAssertNil(opened["workspaceHeaderActions.compact"], "opening built the candidate it doesn't show: \(opened)")

        RenderProbe.reset()
        relayout(window, width: 1440, times: 20)
        let c = RenderProbe.counts
        XCTAssertNil(c["workspaceHeaderActions.compact"], "a relayout rebuilt the header's other candidate: \(c)")
        XCTAssertLessThanOrEqual(c["workspaceHeaderActions.full", default: 0], 1, "20 relayouts rebuilt the header buttons: \(c)")
        XCTAssertEqual(c["root", default: 0], 0, "a resize re-evaluated the window: \(c)")
        // #185's sidebar pager (Workspaces | Ideas) sits beside the page: its pages have fixed widths, so a relayout of the
        // window must not reach them either.
        for key in Self.sidebarKeys {
            XCTAssertEqual(c[key, default: 0], 0, "a relayout re-evaluated the sidebar (\(key)): \(c)")
        }
    }

    /// The sidebar pager's views (`SidebarPager.swift`, #185).
    static let sidebarKeys = ["sidebarTabs", "sidebarPager", "sidebarTrack", "sidebarTabSwitcher", "sidebarWorkspacesPage", "sidebarIdeasPage"]

    /// The same with the Ideas tab showing (the pager's track slid over).
    func testARelayoutDoesNotReachTheSidebarOnTheIdeasTab() {
        let (store, window) = setUp(width: 1440)
        store.sidebarTab = .ideas
        settle(0.6)
        XCTAssertGreaterThan(RenderProbe.counts["sidebarPager", default: 0] + RenderProbe.counts["sidebarTrack", default: 0], 0,
                             "the sidebar pager rendered: \(RenderProbe.counts)")
        RenderProbe.reset()
        relayout(window, width: 1440, times: 20)
        let c = RenderProbe.counts
        for key in Self.sidebarKeys + ["workspaceHeaderActions.compact"] {
            XCTAssertEqual(c[key, default: 0], 0, "a relayout re-evaluated \(key): \(c)")
        }
        RenderProbe.reset()
        settle(1.0)
        XCTAssertEqual(RenderProbe.counts, [:], "idle on the Ideas tab: \(RenderProbe.counts)")
    }

    /// The window's minimum width with the side chat open: the page is narrower, the header still settles on one
    /// candidate. Before the fix: ~5 rebuilds per relayout.
    func testARelayoutDoesNotRebuildTheHeaderInANarrowPage() {
        let (_, window) = setUp(width: 1180) { _, layout in layout.sideChatOpen = true }
        RenderProbe.reset()
        relayout(window, width: 1180, times: 20)
        let c = RenderProbe.counts
        let builds = c["workspaceHeaderActions.compact", default: 0] + c["workspaceHeaderActions.full", default: 0]
        XCTAssertLessThanOrEqual(builds, 2, "20 relayouts rebuilt the header buttons: \(c)")
    }

    /// Voice mode puts the header inside `ChatDetailSplit`, the other container with this shape. Its buttons take the
    /// window's width (`total`, for the detail toggle), so each resize re-evaluates the shown row once; the row it
    /// doesn't show is never built. Before the fix: both rows, on every pass (38 in 20 relayouts).
    func testARelayoutDoesNotRebuildTheHeaderInVoiceMode() throws {
        let (store, window) = setUp(width: 1440)
        let ws = try XCTUnwrap(store.selectedWorkspace)
        store.voice = VoiceSession(orchestratorId: AppStore.agentPane(ws.id), alignmentId: nil, topic: "Idle test")
        settle(0.5)
        RenderProbe.reset()
        relayout(window, width: 1440, times: 20)
        let c = RenderProbe.counts
        XCTAssertNil(c["workspaceHeaderActions.compact"], "a relayout rebuilt the voice header's other candidate: \(c)")
        XCTAssertLessThanOrEqual(c["workspaceHeaderActions.full", default: 0], 20, "more than one rebuild per width change: \(c)")
        // Left alone, it settles.
        RenderProbe.reset()
        settle(1.0)
        XCTAssertEqual(RenderProbe.counts["workspaceHeaderActions.full", default: 0], 0, "idle voice header: \(RenderProbe.counts)")
        store.voice = nil
    }

    // MARK: - Idle settles

    /// Left alone after the first second, with the load guard's `load` events arriving: nothing re-evaluates.
    func testAnIdleWindowSettles() {
        let scenarios: [(String, (AppStore, LayoutPrefs) -> Void)] = [
            ("plain", { _, _ in }),
            ("side chat open", { _, layout in layout.sideChatOpen = true }),
            ("Needs you collapsed", { _, layout in layout.needsYouCollapsed = true }),
            ("side chat open, Needs you collapsed", { _, layout in layout.sideChatOpen = true; layout.needsYouCollapsed = true }),
        ]
        for (name, configure) in scenarios {
            let (store, _) = setUp(width: 1440, configure: configure)
            XCTAssertGreaterThan(RenderProbe.counts["workspacePage", default: 0], 0, "\(name): the page rendered")
            RenderProbe.reset()
            // 2 s idle, with a `load` event every 250 ms (`AppStore.apply(.load)` sets `systemLoad`).
            for i in 0..<8 {
                var load = store.systemLoad ?? SystemLoad(level: .busy)
                load.at = Double(i)
                load.cpu.load1 = Double(i)
                store.systemLoad = load
                settle(0.25)
            }
            let c = RenderProbe.counts
            for key in ["root", "workspacePage", "needsYouBar", "workspaceHeaderActions.full", "workspaceHeaderActions.compact"] + Self.sidebarKeys {
                XCTAssertEqual(c[key, default: 0], 0, "\(name): \(key) kept re-evaluating while idle: \(c)")
            }
            TestWindow.closeAll()
            settle(0.2)
        }
    }

    // MARK: - The widths

    func testThePageWidthIsTheDockLessTheBar() {
        XCTAssertEqual(NeedsYouDockLayout.pageWidth(total: 1200, collapsed: false), 1200 - NeedsYouDockLayout.slot)
        XCTAssertEqual(NeedsYouDockLayout.pageWidth(total: 1200, collapsed: true), 1200)
        // Too narrow for both: the bar floats over the page, which keeps the whole width.
        XCTAssertEqual(NeedsYouDockLayout.pageWidth(total: 600, collapsed: false), 600)
    }

    func testTheChatWidthIsTheSplitLessTheDividerAndColumn() {
        XCTAssertEqual(ChatDetailLayout.chatWidth(total: 1200, detail: 380, besideChat: true), 1200 - 1 - 380)
        XCTAssertEqual(ChatDetailLayout.chatWidth(total: 1200, detail: 380, besideChat: false), 1200)
        XCTAssertEqual(ChatDetailLayout.chatWidth(total: 300, detail: 380, besideChat: true), 0)
    }
}
