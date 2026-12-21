import SwiftUI
import XCTest
@testable import Shephrd

/// #172: the side chat mounted in the window. "Open in side chat" (`AppStore.openInSideChat(paneId:)`) mounts the pane
/// and asks the window to open the panel; a chat left alone on screen takes over loading its pane when the other chat
/// of that pane goes away (`ChatContentLoads.waitForTurn`); and, on a large Workspace in a real (off-screen) window,
/// toggling the sidebar's hover-peek or resizing the side chat doesn't re-evaluate the page between the panels.
/// #177: the page's right column is the floating Needs-you bar now (no Projects list), so the page is counted by
/// `workspacePage` (`WorkspaceAgentView`) and the bar by `needsYouBar`; toggling the bar reflows the page a bounded
/// number of times and then settles (no relayout loop).
@MainActor
final class SideChatMountTests: XCTestCase {
    private let suite = "dev.shephrd.test.side-chat-mount"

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
        return store
    }

    // MARK: - Opening

    func testOpenInSideChatMountsAndRequestsThePanel() throws {
        let store = demoStore(prefs())
        let ws = try XCTUnwrap(store.selectedWorkspace)
        let before = store.sideChat.openRequest
        store.openInSideChat(paneId: "wA:share.w2")
        XCTAssertEqual(store.sideChatTarget(for: ws).paneId, "wA:share.w2")
        XCTAssertTrue(store.sideChat.wantsFocus)
        XCTAssertEqual(store.sideChat.openRequest, before + 1, "the window is asked to open the panel")
    }

    func testOpenInSideChatResolvesEachKindOfPane() {
        let store = demoStore(prefs())
        XCTAssertEqual(store.sideChatWorkspaceId(ofPane: "agent:wA"), "wA", "the Workspace agent")
        XCTAssertEqual(store.sideChatWorkspaceId(ofPane: "wA:feed.lead"), "wA", "a Project's lead")
        XCTAssertEqual(store.sideChatWorkspaceId(ofPane: "wA:feed.w1"), "wA", "a Worker")
        XCTAssertEqual(store.sideChatWorkspaceId(ofPane: "wB:vault.lead"), "wB", "another Workspace's Project")
        XCTAssertNil(store.sideChatWorkspaceId(ofPane: "nowhere"))
    }

    func testOpenInSideChatOnAnotherWorkspacesPaneSelectsIt() {
        let store = demoStore(prefs())
        store.openInSideChat(paneId: "wB:vault.lead")
        XCTAssertEqual(store.selectedWorkspace?.id, "wB")
        XCTAssertEqual(store.sideChatTarget(for: store.selectedWorkspace!).paneId, "wB:vault.lead")
    }

    func testAnUnknownPaneOnlyToasts() {
        let store = demoStore(prefs())
        let before = store.sideChat.openRequest
        store.openInSideChat(paneId: "nowhere")
        XCTAssertEqual(store.sideChat.openRequest, before)
        XCTAssertNotNil(store.toast)
    }

    func testAPaneOnlyThePlanNamesIsStillMountable() throws {
        let store = demoStore(prefs())
        var state = try XCTUnwrap(store.state)
        let i = try XCTUnwrap(state.workspaces[0].orchestrators.firstIndex { $0.id == "wA:share" })
        // The plan names a pane that neither `spawned` nor the server's Workers list carries yet.
        state.workspaces[0].orchestrators[i].spawned = []
        store.state = state
        store.workers["wA:share"] = []
        let pane = try XCTUnwrap(store.plan(for: state.workspaces[0].orchestrators[i])?.allTodos.compactMap(\.paneId).first)
        store.openInSideChat(paneId: pane)
        XCTAssertEqual(store.sideChatTarget(for: state.workspaces[0]).paneId, pane, "not the Supervisor fallback")
    }

    func testTheMainComposerLeavesAPendingSideFocusAlone() {
        let store = demoStore(prefs())
        store.sideChat.wantsFocus = true
        let token = store.composerFocusToken
        store.requestComposerFocus(force: true, unlessSideChat: true)
        XCTAssertEqual(store.composerFocusToken, token)
        store.sideChat.wantsFocus = false
        store.requestComposerFocus(force: true, unlessSideChat: true)
        XCTAssertNotEqual(store.composerFocusToken, token)
    }

    // MARK: - Content loads

    func testAWaitingChatTakesOverWhenTheOwnerGoesAway() async {
        let pane = "handoff-\(UUID().uuidString)"
        let main = UUID(), side = UUID()
        XCTAssertTrue(ChatContentLoads.claim(pane, main))
        var tookOver = false
        let waiter = Task { @MainActor in
            await ChatContentLoads.waitForTurn(pane, side)
            tookOver = ChatContentLoads.owns(pane, side)
        }
        await Task.yield()
        XCTAssertFalse(tookOver)
        ChatContentLoads.release(pane, main)
        await waiter.value
        XCTAssertTrue(tookOver, "the chat left on screen loads the pane now")
        XCTAssertEqual(ChatContentLoads.grants[pane], 2)
        ChatContentLoads.release(pane, side)
    }

    func testACancelledWaitEndsWithoutTakingOver() async {
        let pane = "cancel-\(UUID().uuidString)"
        let main = UUID(), side = UUID()
        XCTAssertTrue(ChatContentLoads.claim(pane, main))
        let waiter = Task { @MainActor in
            await ChatContentLoads.waitForTurn(pane, side)
            return ChatContentLoads.owns(pane, side)
        }
        await Task.yield()
        waiter.cancel()
        let owned = await waiter.value
        XCTAssertFalse(owned)
        ChatContentLoads.release(pane, main)
        XCTAssertNil(ChatContentLoads.grants[pane].flatMap { $0 > 1 ? $0 : nil }, "nobody was handed a cancelled wait")
    }

    // MARK: - The window

    /// Drives the sidebar's hover-peek the way a hover does (only `SidebarPeek` reads it), and a side chat resize in
    /// progress the way the drag does (only `SideChatContainer` reads it).
    @Observable final class ShellDriver {
        var peek = false
        var dragWidth: CGFloat?
    }

    private struct Harness: View {
        var driver: ShellDriver
        var body: some View {
            RootView()
                .environment(\.shellPeekOpen, driver.peek)
                .environment(\.shellSideChatDragWidth, driver.dragWidth)
        }
    }

    /// 100 Projects of 4 Workers each in the demo's first Workspace.
    private func largeStore(_ prefs: UserDefaults) throws -> AppStore {
        let store = demoStore(prefs)
        var state = try XCTUnwrap(store.state)
        state.workspaces[0].orchestrators += (0..<100).map { n in
            let id = "wA:big\(n)"
            return Orchestrator(
                id: id, workspaceId: "wA", name: "Large project \(n)", leadPaneId: "\(id).lead",
                agents: [Agent(paneId: "\(id).lead", tabId: nil, workspaceId: "wA", kind: "claude", name: "Large project \(n)",
                               topic: nil, status: .working, cwd: nil, sessionId: nil, hasTranscript: true, lastActivityAt: nil, handle: nil)],
                status: n % 3 == 0 ? .working : .idle, lastActivityAt: nil, spawnCount: nil,
                spawned: (0..<4).map { SpawnedAgent(paneId: "\(id).w\($0)", workspaceId: "wA", kind: "claude", role: "task", status: .working, topic: "Worker \($0)") },
                needsYou: false, verdict: nil, level: .project, plan: nil, session: nil)
        }
        store.state = state
        return store
    }

    private func settle(_ window: NSWindow, _ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    func testPeekAndResizeDoNotReevaluateThePageOnALargeWorkspace() throws {
        let p = prefs()
        let store = try largeStore(p)
        let layout = LayoutPrefs(defaults: p)
        layout.sidebarCollapsed = true
        layout.sideChatOpen = true
        let driver = ShellDriver()
        RenderProbe.reset()
        RenderProbe.enabled = true
        let window = TestWindow.make(Harness(driver: driver).environment(store).environment(layout),
                                     size: NSSize(width: 1600, height: 1000))
        settle(window, 1.0)
        // The page is really there: the Workspace agent tab and its Needs-you bar, beside the open side chat.
        XCTAssertGreaterThan(RenderProbe.counts["workspacePage"] ?? 0, 0, "the page rendered")
        XCTAssertGreaterThan(RenderProbe.counts["needsYouBar"] ?? 0, 0, "the Needs-you bar rendered")
        XCTAssertNil(RenderProbe.counts["todoList"], "no Projects list in the right column (#177)")

        // The first peek mounts the sidebar over the page: at most one page pass (a one-off, not per hover).
        settle(window, 0.3)
        RenderProbe.reset()
        driver.peek = true
        settle(window, 0.05)
        driver.peek = false
        settle(window, 0.3)
        let firstPeek = RenderProbe.counts
        XCTAssertLessThanOrEqual(firstPeek["root", default: 0], 1, "the first peek: \(firstPeek)")
        XCTAssertLessThanOrEqual(firstPeek["workspacePage", default: 0], 1, "the first peek re-evaluated the page more than once: \(firstPeek)")

        // Then hover-peek in and out, 20 times: nothing in the page runs.
        RenderProbe.reset()
        for _ in 0..<20 {
            driver.peek.toggle()
            settle(window, 0.02)
        }
        let afterPeek = RenderProbe.counts
        XCTAssertEqual(afterPeek["root", default: 0], 0, "peek re-evaluated the window: \(afterPeek)")
        XCTAssertEqual(afterPeek["workspacePage", default: 0], 0, "peek re-evaluated the page: \(afterPeek)")
        XCTAssertEqual(afterPeek["needsYouBar", default: 0], 0, "peek re-evaluated the Needs-you bar: \(afterPeek)")

        // Drag the side chat's edge: 24 ticks, narrower and wider than where it started.
        RenderProbe.reset()
        for i in 0..<24 {
            driver.dragWidth = LayoutPrefs.sideChatRange.lowerBound + CGFloat(i) * 10
            settle(window, 0.02)
        }
        let afterDrag = RenderProbe.counts
        XCTAssertEqual(afterDrag["root", default: 0], 0, "a drag re-evaluated the window: \(afterDrag)")
        XCTAssertEqual(afterDrag["workspacePage", default: 0], 0, "a drag re-evaluated the page: \(afterDrag)")
        XCTAssertEqual(afterDrag["needsYouBar", default: 0], 0, "a drag re-evaluated the Needs-you bar: \(afterDrag)")

        // The drag ends: the width is committed and the page reflows once, not once per tick.
        RenderProbe.reset()
        layout.sideChatWidth = 520
        driver.dragWidth = nil
        settle(window, 0.3)
        let afterCommit = RenderProbe.counts
        XCTAssertLessThanOrEqual(afterCommit["workspacePage", default: 0], 2, "the drop reflowed the page more than once: \(afterCommit)")
        XCTAssertLessThanOrEqual(afterCommit["needsYouBar", default: 0], 2, "the drop reflowed the bar more than once: \(afterCommit)")
    }

    // MARK: - The chat on the left (the Figma design view)

    private final class Frames { var page: CGRect = .zero; var chat: CGRect = .zero }

    private struct SlotHarness: View {
        var side: ChatSide
        var pageIdeal: CGFloat
        var frames: Frames
        var body: some View {
            ChatSlotLayout(side: side, pageIdeal: pageIdeal) {
                Color.blue.background(GeometryReader { g in Color.clear.onAppear { frames.page = g.frame(in: .named("slot")) }.onChange(of: g.size) { frames.page = g.frame(in: .named("slot")) } })
                Color.red.frame(minWidth: 316, idealWidth: 396, maxWidth: 396)
                    .background(GeometryReader { g in Color.clear.onAppear { frames.chat = g.frame(in: .named("slot")) }.onChange(of: g.size) { frames.chat = g.frame(in: .named("slot")) } })
            }
            .coordinateSpace(name: "slot")
        }
    }

    private func slot(_ side: ChatSide, width: CGFloat, pageIdeal: CGFloat = 0) -> Frames {
        let f = Frames()
        let window = TestWindow.make(SlotHarness(side: side, pageIdeal: pageIdeal, frames: f), size: NSSize(width: width, height: 400))
        settle(window, 0.2)
        return f
    }

    /// One layout for both sides: the chat on the leading edge puts the page after it, on the trailing edge before it.
    func testTheChatSlotPlacesTheChatOnEitherEdge() {
        let left = slot(.leading, width: 1200)
        XCTAssertEqual(left.chat.minX, 0, accuracy: 0.5)
        XCTAssertEqual(left.page.minX, left.chat.width, accuracy: 0.5)
        XCTAssertEqual(left.chat.width, 396, accuracy: 0.5)
        let right = slot(.trailing, width: 1200)
        XCTAssertEqual(right.page.minX, 0, accuracy: 0.5)
        XCTAssertEqual(right.chat.maxX, 1200, accuracy: 0.5)
        XCTAssertEqual(right.page.width, 1200 - 396, accuracy: 0.5)
    }

    /// Narrow: the chat gives up width (down to its lower bound) before the page gets less than its ideal.
    func testTheChatNarrowsBeforeThePageDoes() {
        // 1000 wide, the page wants 700: the chat gets 300 (above its 316 floor, so it takes the floor).
        let tight = slot(.leading, width: 1000, pageIdeal: 700)
        XCTAssertEqual(tight.chat.width, 316, accuracy: 0.5, "narrowed to its lower bound")
        XCTAssertEqual(tight.page.width, 684, accuracy: 0.5, "the page gives up the rest, after the chat is at its floor")
        let roomy = slot(.leading, width: 1100, pageIdeal: 700)
        XCTAssertEqual(roomy.chat.width, 396, accuracy: 0.5)
        XCTAssertGreaterThanOrEqual(roomy.page.width, 700)
        let between = slot(.leading, width: 1050, pageIdeal: 700)
        XCTAssertEqual(between.chat.width, 350, accuracy: 0.5, "narrows smoothly")
    }

    /// The same page-count budget as the right side: with the design view open and the chat on the left, a peek and a resize drag
    /// don't re-evaluate the page, and the drop reflows it once.
    func testPeekAndResizeOnTheLeftDoNotReevaluateThePage() throws {
        let p = prefs()
        let store = try largeStore(p)
        let layout = LayoutPrefs(defaults: p)
        layout.sidebarCollapsed = true
        layout.sideChatOpen = true
        let driver = ShellDriver()
        RenderProbe.reset()
        RenderProbe.enabled = true
        store.viewingFigma = FigmaRef(workspaceId: "wA", fileKey: nil, pageId: nil)
        let window = TestWindow.make(Harness(driver: driver).environment(store).environment(layout).environment(\.renderingSnapshot, true),
                                     size: NSSize(width: 1600, height: 1000))
        settle(window, 1.0)
        settle(window, 0.3)
        RenderProbe.reset()
        for _ in 0..<20 { driver.peek.toggle(); settle(window, 0.02) }
        XCTAssertEqual(RenderProbe.counts["root", default: 0], 0, "peek re-evaluated the window: \(RenderProbe.counts)")
        XCTAssertEqual(RenderProbe.counts["workspacePage", default: 0], 0, "peek re-evaluated the page: \(RenderProbe.counts)")
        RenderProbe.reset()
        for i in 0..<24 { driver.dragWidth = LayoutPrefs.sideChatRange.lowerBound + CGFloat(i) * 10; settle(window, 0.02) }
        XCTAssertEqual(RenderProbe.counts["root", default: 0], 0, "a drag re-evaluated the window: \(RenderProbe.counts)")
        XCTAssertEqual(RenderProbe.counts["workspacePage", default: 0], 0, "a drag re-evaluated the page: \(RenderProbe.counts)")
        RenderProbe.reset()
        layout.sideChatWidthLeft = 520
        driver.dragWidth = nil
        settle(window, 0.3)
        XCTAssertLessThanOrEqual(RenderProbe.counts["workspacePage", default: 0], 2, "the drop reflowed the page more than once: \(RenderProbe.counts)")
        XCTAssertEqual(layout.sideChatWidth, LayoutPrefs.defaultSideChatWidth, "the right side's width is its own")
    }

    /// #177: collapsing and expanding the floating Needs-you bar next to the open side chat reflows the page once per
    /// toggle (bounded), and once the animation is over nothing re-evaluates on its own: no GeometryReader → state →
    /// layout loop. The pill shows while collapsed, the bar while expanded.
    func testTogglingNeedsYouReflowsOnceAndSettles() throws {
        let p = prefs()
        let store = try largeStore(p)
        let layout = LayoutPrefs(defaults: p)
        layout.sideChatOpen = true
        RenderProbe.reset()
        RenderProbe.enabled = true
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1440, height: 900))
        settle(window, 1.0)
        XCTAssertGreaterThan(RenderProbe.counts["needsYouBar"] ?? 0, 0, "expanded by default")

        for i in 0..<10 {
            RenderProbe.reset()
            layout.toggleNeedsYou()
            settle(window, 0.35)
            let c = RenderProbe.counts
            XCTAssertEqual(layout.needsYouCollapsed, i % 2 == 0)
            XCTAssertEqual(c["root", default: 0], 0, "toggling Needs you re-evaluated the window: \(c)")
            XCTAssertLessThanOrEqual(c["workspacePage", default: 0], 3, "toggle \(i) reflowed the page too often: \(c)")
            if layout.needsYouCollapsed {
                XCTAssertEqual(c["needsYouBar", default: 0], 0, "a collapsed bar isn't evaluated: \(c)")
            } else {
                XCTAssertGreaterThan(c["needsYouBar", default: 0], 0, "the expanded bar is back: \(c)")
            }
        }
        // Settled: left alone, nothing runs.
        RenderProbe.reset()
        settle(window, 0.6)
        let idle = RenderProbe.counts
        XCTAssertEqual(idle["workspacePage", default: 0], 0, "the page kept re-evaluating after the toggle: \(idle)")
        XCTAssertEqual(idle["needsYouBar", default: 0], 0, "the bar kept re-evaluating after the toggle: \(idle)")
    }

    /// "K need you" in the header and a notification click expand a collapsed bar.
    func testFocusNeedsYouExpandsTheCollapsedBar() throws {
        let p = prefs()
        let store = demoStore(p)
        let layout = LayoutPrefs(defaults: p)
        layout.needsYouCollapsed = true
        store.select(tab: .workspaceAgent)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1440, height: 900))
        settle(window, 0.4)
        // Bounded: the pre-fix app never came back from this (a pin-to-end loop), and a hang here froze the suite.
        let done = expectation(description: "focus Needs you returns and expands the bar")
        DispatchQueue.main.async {
            store.focusNeedsYou += 1
            self.settle(window, 0.3)
            done.fulfill()
        }
        wait(for: [done], timeout: 30)
        XCTAssertFalse(layout.needsYouCollapsed)
    }

    func testTheSameChatOnThePageAndInThePanelLoadsOnceAndHandsOver() throws {
        // Earlier tests' windows finish tearing down (their chats release their panes) before counting.
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        let p = prefs()
        let store = demoStore(p)
        let layout = LayoutPrefs(defaults: p)
        let pane = AppStore.agentPane("wA")
        let before = ChatContentLoads.grants[pane] ?? 0
        // The main page is the Workspace agent's tab; the side panel is closed.
        store.select(tab: .workspaceAgent)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1440, height: 900))
        settle(window, 0.5)
        XCTAssertEqual((ChatContentLoads.grants[pane] ?? 0) - before, 1, "the page's chat loads it")

        // The side panel opens on a saved mount of the same chat (the default is the Supervisor now): it waits rather than loading it again.
        store.setSideChatMount(paneId: pane, workspaceId: "wA")
        layout.showSideChat()
        settle(window, 0.5)
        XCTAssertEqual(store.sideChatTarget(for: store.selectedWorkspace!).paneId, pane)
        XCTAssertEqual((ChatContentLoads.grants[pane] ?? 0) - before, 1, "two chats of one pane load it once")

        // The page moves to a Project tab: the side panel's chat is the only one left, and takes over loading it.
        store.select(tab: .project("wA:share"))
        settle(window, 0.5)
        XCTAssertEqual((ChatContentLoads.grants[pane] ?? 0) - before, 2, "the side panel took over")
    }

    func testOpenRequestOpensThePanelInTheWindow() {
        let p = prefs()
        let store = demoStore(p)
        let layout = LayoutPrefs(defaults: p)
        XCTAssertFalse(layout.sideChatOpen)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1440, height: 900))
        settle(window, 0.3)
        store.openInSideChat(paneId: "wA:share.w2")
        settle(window, 0.3)
        XCTAssertTrue(layout.sideChatOpen)
    }
}
