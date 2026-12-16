import XCTest
@testable import Shephrd

/// The right side chat panel's model (`SideChat.swift`): which chats a Workspace offers, the per-Workspace mount kept
/// in the prefs with its fallback, the focus request, and the shared content loader that keeps two chats of one pane
/// from both polling (`ChatContentLoads`, ChatView.swift).
@MainActor
final class SideChatTests: XCTestCase {
    private let suite = "dev.shephrd.test.side-chat"

    override func tearDown() {
        UserDefaults.standard.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    private func prefs(fresh: Bool) -> UserDefaults {
        let p = UserDefaults(suiteName: suite)!
        if fresh { p.removePersistentDomain(forName: suite) }
        return p
    }

    private func demoStore(fresh: Bool = true) -> AppStore {
        let store = AppStore(demo: true, prefs: prefs(fresh: fresh))
        DemoData.load(into: store)
        return store
    }

    private func workspace(_ store: AppStore) throws -> Workspace {
        try XCTUnwrap(store.workspaces.first { $0.id == "wA" })
    }

    func testTargetsListTheWorkspaceAgentThenEachProjectWithItsWorkers() throws {
        let store = demoStore()
        let targets = store.sideChatTargets(in: try workspace(store))
        XCTAssertEqual(targets.first?.paneId, Supervisor.paneId)
        XCTAssertEqual(targets.first?.kind, .supervisor)
        XCTAssertEqual(targets.first?.label, "Supervisor")
        XCTAssertEqual(targets[1].paneId, "agent:wA")
        XCTAssertEqual(targets[1].kind, .workspaceAgent)
        XCTAssertEqual(Set(targets.map(\.paneId)).count, targets.count, "no pane listed twice")

        let lead = try XCTUnwrap(targets.firstIndex { $0.paneId == "wA:share.lead" })
        XCTAssertEqual(targets[lead].kind, .project)
        XCTAssertEqual(targets[lead].label, "Share links staging")
        // Its Workers follow it, before the next Project.
        XCTAssertEqual(targets[lead + 1].paneId, "wA:share.w2")
        XCTAssertEqual(targets[lead + 1].kind, .worker)
        XCTAssertEqual(targets[lead + 1].label, "Show scan details on the shared signal")
        XCTAssertEqual(targets[lead + 1].detail, "Share links staging")
        XCTAssertEqual(targets[lead + 1].orchestratorId, "wA:share")
        XCTAssertEqual(targets[lead + 2].paneId, "wA:share.w3")
        XCTAssertTrue(targets.contains { $0.paneId == "wA:feed.w1" && $0.kind == .worker })
    }

    func testDefaultMountIsTheSupervisor() throws {
        let store = demoStore()
        let target = store.sideChatTarget(for: try workspace(store))
        XCTAssertEqual(target.paneId, "agent:supervisor")
        XCTAssertEqual(target.kind, .supervisor)
    }

    func testASavedWorkspaceAgentMountIsKept() throws {
        let store = demoStore()
        store.setSideChatMount(paneId: "agent:wA", workspaceId: "wA")
        XCTAssertEqual(store.sideChatTarget(for: try workspace(store)).paneId, "agent:wA")
        let next = demoStore(fresh: false)
        XCTAssertEqual(next.sideChatTarget(for: try workspace(next)).paneId, "agent:wA", "kept across a relaunch")
    }

    func testTheSupervisorShowsThePagesTranscript() throws {
        let store = demoStore()
        let target = store.sideChatTarget(for: try workspace(store))
        XCTAssertEqual(store.messages(for: target.paneId).count, store.transcripts[Supervisor.paneId]?.count)
        XCTAssertFalse(store.messages(for: target.paneId).isEmpty)
    }

    func testOpeningTheSupervisorMountsItInTheSelectedWorkspace() throws {
        let store = demoStore()
        store.setSideChatMount(paneId: "wA:share.w2", workspaceId: "wA")
        store.openInSideChat(paneId: Supervisor.paneId)
        XCTAssertEqual(store.sideChatTarget(for: try workspace(store)).paneId, Supervisor.paneId)
        XCTAssertEqual(store.selectedWorkspace?.id, "wA", "it doesn't select a pseudo-Workspace")
    }

    func testTheSideChatIsHiddenOnlyOnTheSupervisorPage() {
        let store = demoStore()
        store.showOverview = true
        store.overviewTab = .supervisor
        XCTAssertTrue(store.supervisorPageShowing)
        store.overviewTab = .standup
        XCTAssertFalse(store.supervisorPageShowing)
        store.showOverview = false
        store.overviewTab = .supervisor
        XCTAssertFalse(store.supervisorPageShowing)
    }

    func testOpenInSideChatMountsPersistsAndAsksForFocus() throws {
        let store = demoStore()
        XCTAssertFalse(store.sideChat.wantsFocus)
        store.openInSideChat(paneId: "wA:share.w2", workspaceId: "wA")
        XCTAssertEqual(store.sideChatTarget(for: try workspace(store)).paneId, "wA:share.w2")
        XCTAssertTrue(store.sideChat.wantsFocus)
        XCTAssertEqual(prefs(fresh: false).string(forKey: "sideChat.mount.wA"), "wA:share.w2")

        // A relaunch restores it.
        let next = demoStore(fresh: false)
        XCTAssertEqual(next.sideChatTarget(for: try workspace(next)).paneId, "wA:share.w2")
        XCTAssertFalse(next.sideChat.wantsFocus, "a restored mount doesn't take focus")
    }

    func testMountsArePerWorkspace() throws {
        let store = demoStore()
        store.setSideChatMount(paneId: "wA:feed.lead", workspaceId: "wA")
        store.setSideChatMount(paneId: "somewhere-else", workspaceId: "wB")
        XCTAssertEqual(store.sideChatTarget(for: try workspace(store)).paneId, "wA:feed.lead")
        XCTAssertFalse(store.sideChat.wantsFocus, "setting the mount alone doesn't ask for focus")
    }

    func testAGonePaneFallsBackToTheSupervisor() throws {
        let store = demoStore()
        store.setSideChatMount(paneId: "wA:closed-long-ago.lead", workspaceId: "wA")
        XCTAssertEqual(store.sideChatTarget(for: try workspace(store)).paneId, "agent:supervisor")
    }

    func testSendingFromAWorkerChatShowsTheMessageInIt() {
        let store = demoStore()
        store.send("rerun the snapshot tests", to: "wA:share.w2", showIn: "wA:share.w2")
        XCTAssertEqual(store.messages(for: "wA:share.w2").last?.text, "rerun the snapshot tests")
    }

    func testOnlyOneChatLoadsAPaneAtATime() {
        let main = UUID(), side = UUID()
        XCTAssertTrue(ChatContentLoads.claim("p1", main))
        XCTAssertTrue(ChatContentLoads.claim("p1", main), "the owner keeps loading")
        XCTAssertFalse(ChatContentLoads.claim("p1", side), "a second chat of the same pane doesn't")
        XCTAssertTrue(ChatContentLoads.claim("p2", side), "other panes are independent")
        ChatContentLoads.release("p1", side)
        XCTAssertFalse(ChatContentLoads.claim("p1", side), "only the owner releases")
        ChatContentLoads.release("p1", main)
        XCTAssertTrue(ChatContentLoads.claim("p1", side), "the other chat takes over once the first is gone")
        ChatContentLoads.release("p1", side)
        ChatContentLoads.release("p2", side)
    }

    func testRegularStyleKeepsTheMainChatsSpacing() {
        XCTAssertEqual(ChatStyle.regular.rowSpacing, 22)
        XCTAssertEqual(ChatStyle.regular.verticalPadding, 24)
        XCTAssertEqual(ChatStyle.regular.composerBottom, 18)
        XCTAssertLessThan(ChatStyle.compact.rowSpacing, ChatStyle.regular.rowSpacing)
    }
}
