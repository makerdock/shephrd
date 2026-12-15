import XCTest
@testable import Shephrd

/// The Workspace agent's Session tracker (`agentSessions`): decode, the check/strike rules, the click, the groups.
@MainActor
final class SessionTrackerTests: XCTestCase {
    private typealias S = WorkspaceSessionsSnapshot

    func testDecodesARowAndAnUnknownStateLeniently() throws {
        let json = """
        [{"id":"wA:t1","requestId":"req_1","title":"T","branch":null,"state":"running","outcome":"pr","prs":[{"url":"https://github.com/o/r/pull/9","number":9,"state":null}],
          "startedAt":1000,"endedAt":null,"closedId":null,"archived":false,"cloud":true},
         {"id":"wA:t2","requestId":null,"title":"U","branch":"b","state":"someday","outcome":null,"startedAt":1,"endedAt":2,"closedId":"cs_1","archived":true,"cloud":false}]
        """
        let rows = try JSONDecoder().decode([AgentSessionRow].self, from: Data(json.utf8))
        XCTAssertEqual(rows[0].state, .running)
        XCTAssertEqual(rows[0].prs.first?.number, 9)
        XCTAssertEqual(rows[1].state, .unknown)
        XCTAssertTrue(rows[1].prs.isEmpty, "a missing prs list is empty")
    }

    func testAWorkspacePatchCarriesAgentSessions() throws {
        let json = #"{"id":"wA","agentSessions":[{"id":"x","title":"T","state":"done","startedAt":1,"endedAt":2,"archived":false,"cloud":false}]}"#
        let patch = try JSONDecoder().decode(WorkspacePatch.self, from: Data(json.utf8))
        XCTAssertEqual(patch.agentSessions?.count, 1)
    }

    func testDoneAndClosedAreStruckAndChecked() {
        for s in [AgentSessionState.done, .closed] {
            XCTAssertTrue(SessionTracker.isStruck(s))
            XCTAssertEqual(SessionTracker.check(s), .done)
        }
        for s in [AgentSessionState.queued, .running, .blocked] { XCTAssertFalse(SessionTracker.isStruck(s)) }
        XCTAssertEqual(SessionTracker.check(.running), .working)
        XCTAssertEqual(SessionTracker.check(.blocked), .waiting)
    }

    func testGroupsKeepTheServersOrderAndNothingIsDropped() {
        let rows = S.worst()
        let g = SessionTracker.groups(rows)
        XCTAssertEqual(g.active.count + g.ended.count, rows.count, "85 rows in, 85 out")
        XCTAssertEqual(g.active.map(\.id), ["wA:t1", "wA:t2", "wA:t3"])
        XCTAssertEqual(g.ended.first?.id, "wA:t4")
        XCTAssertTrue(g.ended.contains { $0.archived }, "archived rows stay")
    }

    func testWhatAClickOpens() {
        let live = S.row(1, "L", .running, minutes: 1)
        XCTAssertEqual(SessionTracker.action(live, liveTab: true, closedReadable: false), .tab("wA:t1"))
        let closed = S.row(2, "C", .closed, minutes: 1)
        XCTAssertEqual(SessionTracker.action(closed, liveTab: false, closedReadable: true), .closed("cs_2"))
        XCTAssertEqual(SessionTracker.action(closed, liveTab: false, closedReadable: false), .none)
        XCTAssertEqual(SessionTracker.action(S.row(3, "Q", .queued, minutes: 0), liveTab: false, closedReadable: false), .none)
    }

    func testAClosedSessionPastTheCapOpensOnceRead() throws {
        let store = AppStore(demo: true, prefs: UserDefaults(suiteName: "dev.shephrd.tests.session-tracker")!)
        DemoData.load(into: store)
        var old = try XCTUnwrap(store.closedSession("cs_wallet"))
        old.id = "cs_past_the_cap"
        XCTAssertNil(store.closedSession(old.id))
        store.openClosedCard(old.id, workspaceId: old.workspaceId)
        XCTAssertEqual(store.tabByWorkspace[old.workspaceId], .closed(old.id))
        store.fetchedClosed[old.id] = old // what `loadClosed` stores
        XCTAssertEqual(store.closedSession(old.id)?.id, old.id)
    }

    func testTheWhenLineSaysStartedOrHowItEnded() {
        let now = Date()
        XCTAssertTrue(SessionTracker.when(S.row(1, "a", .running, minutes: 5), now: now).hasPrefix("started "))
        XCTAssertTrue(SessionTracker.when(S.row(2, "a", .done, minutes: 5), now: now).hasPrefix("done "))
        XCTAssertTrue(SessionTracker.when(S.row(3, "a", .closed, minutes: 5), now: now).hasPrefix("closed "))
    }

    func testTheDemoWorkspaceShowsTheTracker() throws {
        let store = AppStore(demo: true, prefs: UserDefaults(suiteName: "dev.shephrd.tests.session-tracker")!)
        DemoData.load(into: store)
        XCTAssertFalse(try XCTUnwrap(store.workspaces.first { $0.id == "wA" }).agentSessions.isEmpty)
    }

    func testAccordionHasASessionsSection() {
        XCTAssertEqual(WorkspaceAccordionSection.sessions.title, "Sessions")
        XCTAssertEqual(WorkspaceAccordionSection(rawValue: "sessions"), .sessions)
    }

    func testNeedsYouAndBlockedAreActiveAndDistinct() throws {
        let json = #"[{"id":"a","title":"T","state":"needs-you","startedAt":1,"archived":false,"cloud":false,"harness":"codex","prs":[{"url":"u","number":1,"state":"open","checks":"failing","title":"t"}]}]"#
        let row = try XCTUnwrap(try JSONDecoder().decode([AgentSessionRow].self, from: Data(json.utf8)).first)
        XCTAssertEqual(row.state, .needsYou)
        XCTAssertTrue(row.state.isActive)
        XCTAssertTrue(AgentSessionState.blocked.isActive)
        XCTAssertEqual(SessionTracker.label(.needsYou), "Needs you")
        XCTAssertEqual(SessionTracker.label(.blocked), "Blocked")
        XCTAssertEqual(row.harness, "codex")
        XCTAssertEqual(row.prs.first?.checks, "failing")
    }

    func testChipToneFollowsTheLiveState() {
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, "merged")), .merged)
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, "closed")), .closed)
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, "open", checks: "failing")), .failing)
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, "open", checks: "pending")), .pending)
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, "draft")), .draft)
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, "open")), .open)
        XCTAssertEqual(SessionTracker.chipTone(S.pr(1, nil)), .unknown, "a PR no read has seen yet")
        XCTAssertTrue(SessionTracker.chipText(S.pr(1, nil)).contains("State not read yet"))
    }
}
