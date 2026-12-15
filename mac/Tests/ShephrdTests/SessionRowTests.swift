import SwiftUI
import XCTest
@testable import Shephrd

/// A Session row in the Workspace agent's chat opens what its tool result names, and says why when it failed.
@MainActor
final class SessionRowTests: XCTestCase {
    private func demoStore() -> AppStore {
        let suite = "dev.shephrd.tests.session-rows"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        return store
    }

    private func parse(_ tool: String, _ state: ToolState, _ result: String?) -> SessionToolOutcome {
        SessionToolOutcome.parse(tool: tool, state: state, result: result)
    }

    private func parse(_ tool: String, _ result: String) -> SessionToolOutcome { parse(tool, .ok, result) }

    func testResultsReadAsOutcomes() {
        XCTAssertEqual(parse("spawn_session", .pending, nil), .pending)
        XCTAssertEqual(parse("spawn_session", #"{"orchestratorId":"w1:t67","branch":"feat/x"}"#), .opens("w1:t67"))
        XCTAssertEqual(parse("send_to_session", #"{"sent":"w1:t67","requestId":"r"}"#), .opens("w1:t67"))
        XCTAssertEqual(parse("reopen_session", #"{"tabId":"w1:t70","resumed":true}"#), .opens("w1:t70"))
        XCTAssertEqual(parse("close_session", #"{"closed":true,"closedId":"cs_1","removedWorktree":true,"kept":[]}"#), .closed("cs_1"))
        XCTAssertEqual(parse("spawn_session", #"{"queued":true,"id":"q1","position":1,"reason":"full"}"#), .queued)
        XCTAssertEqual(parse("read_session", "transcript text"), .none)
    }

    func testFailuresCarryTheirMessage() {
        XCTAssertEqual(parse("close_session", #"{"closed":false,"reason":"\"A\" has 2 uncommitted files."}"#), .failed("\"A\" has 2 uncommitted files."))
        XCTAssertEqual(parse("spawn_session", .error, "10 cloud boxes are already running"), .failed("10 cloud boxes are already running"))
        XCTAssertEqual(parse("send_to_session", "No Session \"x\". Call list_sessions."), .failed("No Session \"x\". Call list_sessions."))
        XCTAssertEqual(parse("spawn_session", .error, nil), .failed("The call failed."))
    }

    func testClickSelectsTheSessionsTab() throws {
        let store = demoStore()
        let ws = try XCTUnwrap(store.workspaces.first { $0.orchestrators.count > 1 })
        let target = ws.orchestrators[1].id
        store.selectedWorkspaceId = nil
        let action = try XCTUnwrap(store.sessionRowAction(.opens(target)))
        XCTAssertEqual(action, .tab(target))
        store.perform(action)
        XCTAssertEqual(store.selectedWorkspaceId, ws.id)
        XCTAssertEqual(store.tabByWorkspace[ws.id], .project(target))
    }

    func testNothingToOpenIsNotClickable() {
        let store = demoStore()
        XCTAssertNil(store.sessionRowAction(.pending))
        XCTAssertNil(store.sessionRowAction(.failed("refused")))
        XCTAssertNil(store.sessionRowAction(.opens("w9:t99")))
        XCTAssertNil(store.sessionRowAction(.closed("cs_missing")))
    }

    func testClosedSessionOpensItsHistory() throws {
        let store = demoStore()
        let closed = try XCTUnwrap(store.workspaces.flatMap(\.closedSessions).first)
        XCTAssertEqual(store.sessionRowAction(.closed(closed.id)), .closed(closed.id))
        // A Session that closed since its row was written: the same click lands on its history.
        XCTAssertEqual(store.sessionRowAction(.opens(closed.orchestratorId)), .closed(closed.id))
        store.perform(.closed(closed.id))
        XCTAssertEqual(store.tabByWorkspace[closed.workspaceId], .closed(closed.id))
    }

    func testQueuedRowShowsTheQueue() throws {
        let store = demoStore()
        let action = try XCTUnwrap(store.sessionRowAction(.queued))
        XCTAssertFalse(store.showLoadDetails)
        store.perform(action)
        XCTAssertTrue(store.showLoadDetails)
    }

    func testLabelsAndLongErrors() {
        XCTAssertEqual(SessionChip.accessibilityLabel(.tab("w1:t1"), title: "Prompt step"), "Open Session Prompt step")
        XCTAssertFalse(SessionChip.errorIsLong("has 2 uncommitted files"))
        XCTAssertTrue(SessionChip.errorIsLong(SessionRowSnapshot.longError))
    }

    // MARK: Names

    private func record(_ id: String, _ short: String, closed: String? = nil) -> SessionRecord {
        SessionRecord(id: id, workspaceId: "w1", title: "\(short) long title", shortName: short, branch: "feat/x", requestId: "req_1", closedId: closed, closedAt: closed == nil ? nil : 1, prs: [], openedAt: 0)
    }

    func testNameOfALiveSessionIsItsShortName() throws {
        let store = demoStore()
        var ws = try XCTUnwrap(store.workspaces.first { $0.orchestrators.contains { $0.session != nil } })
        let i = try XCTUnwrap(ws.orchestrators.firstIndex { $0.session != nil })
        ws.orchestrators[i].session?.shortName = "Pager top right"
        // Read first: reading the store inside a change to it is an exclusivity crash.
        let all = store.workspaces.map { $0.id == ws.id ? ws : $0 }
        store.state?.workspaces = all
        let id = ws.orchestrators[i].id
        XCTAssertEqual(store.sessionName(ids: [id], input: ["title": "Feature: something else entirely"], resultShortName: nil), "Pager top right")
    }

    func testNameOfAClosedSessionComesFromItsRecord() {
        let store = demoStore()
        store.sessionRecords["w1:t64"] = record("w1:t64", "Image viewer", closed: "cs_iv")
        store.sessionRecords["cs_iv"] = store.sessionRecords["w1:t64"]
        // close_session's row: the tab id it was given, the closed id its result carries.
        let ids = store.sessionIds(outcome: .closed("cs_iv"), input: ["session": "w1:t64", "reason": "merged"])
        XCTAssertEqual(ids, ["cs_iv", "w1:t64"])
        XCTAssertEqual(store.sessionName(ids: ids, input: ["session": "w1:t64"], resultShortName: nil), "Image viewer")
        // Not the id: "Closed w1:t64" was the bug.
        XCTAssertNotEqual(store.sessionName(ids: ids, input: [:], resultShortName: nil), "w1:t64")
    }

    func testAnAlphanumericTabIdIsLookedUpNotShortened() {
        let store = demoStore()
        let input: [String: Any] = ["session": "w1F0:tG"]
        XCTAssertEqual(store.sessionIds(outcome: .none, input: input), ["w1F0:tG"])
        XCTAssertEqual(store.sessionName(ids: ["w1F0:tG"], input: input, resultShortName: nil), "w1F0:tG") // was "W1F0"
        store.sessionRecords["w1F0:tG"] = record("w1F0:tG", "Image viewer")
        XCTAssertEqual(store.sessionName(ids: ["w1F0:tG"], input: input, resultShortName: nil), "Image viewer")
    }

    func testARecordReadWhileOpenIsAskedForOnceMoreWhenTheTabGoes() throws {
        let store = demoStore()
        let live = try XCTUnwrap(store.workspaces.flatMap(\.orchestrators).first).id
        XCTAssertEqual(store.sessionRecordsToAsk([live]), [live])
        store.sessionRecordsAsked = [live, "w9:t1", "w9:t2"]
        store.sessionRecords = [live: record(live, "Live"), "w9:t1": record("w9:t1", "Gone"), "w9:t2": record("w9:t2", "Closed", closed: "cs_2")]
        XCTAssertEqual(store.sessionRecordsToAsk([live, "w9:t1", "w9:t2"]), ["w9:t1"])
    }

    func testNameOfAnUnknownSessionFallsBackToTheCallThenTheId() {
        let store = demoStore()
        // A legacy spawn row: no record, no live tab; the title it carried, shortened.
        XCTAssertEqual(store.sessionName(ids: ["w9:t1"], input: ["title": "Feature: add a prompt-enrichment step to spawn_session"], resultShortName: nil), "Prompt-enrichment step")
        XCTAssertEqual(store.sessionName(ids: ["w9:t1"], input: ["title": "Whatever"], resultShortName: "Image viewer"), "Image viewer")
        XCTAssertEqual(store.sessionName(ids: ["w9:t1"], input: ["title": "Whatever", "shortName": "Pager top right"], resultShortName: nil), "Pager top right")
        // Nothing but an id.
        XCTAssertEqual(store.sessionName(ids: ["w9:t1"], input: [:], resultShortName: nil), "w9:t1")
        XCTAssertEqual(store.sessionName(ids: [], input: [:], resultShortName: nil), "session")
        // A name the agent typed, not an id.
        XCTAssertEqual(store.sessionName(ids: [], input: ["session": "Share links staging"], resultShortName: nil), "Share links staging")
    }

    func testShorteningMatchesTheServer() {
        XCTAssertEqual(SessionNames.shorten("Image viewer: caption, Esc, tap-out"), "Image viewer")
        XCTAssertEqual(SessionNames.shorten("Draft persistence across app restarts and crashes"), "Draft persistence across app")
        XCTAssertEqual(SessionNames.shorten("Share links staging"), "Share links staging")
        XCTAssertTrue(SessionNames.isId("w1:t64"))
        // herdr's real ids are digits and capitals; a machine move derives `mt…` ones.
        for id in ["w1F0:tG", "w1F0:t17", "w1G8:t1", "wZ:mt0a1b2c3d4e"] { XCTAssertTrue(SessionNames.isId(id), id) }
        XCTAssertTrue(SessionNames.isId("cs_1a2b"))
        XCTAssertFalse(SessionNames.isId("web:theme"))
        XCTAssertFalse(SessionNames.isId("Share links"))
    }

    func testRowTagsAreVerbsNotPrompts() {
        XCTAssertEqual(SessionChip.verb("spawn_session", outcome: .opens("w1:t1"), pending: false), "Started")
        XCTAssertEqual(SessionChip.verb("spawn_session", outcome: .pending, pending: true), "Starting")
        XCTAssertEqual(SessionChip.verb("spawn_session", outcome: .queued, pending: false), "Queued")
        XCTAssertEqual(SessionChip.verb("send_to_session", outcome: .opens("w1:t1"), pending: false), "Sent to")
        XCTAssertEqual(SessionChip.verb("reopen_session", outcome: .opens("w1:t1"), pending: false), "Reopened")
        XCTAssertEqual(SessionChip.verb("close_session", outcome: .closed("cs_1"), pending: false), "Closed")
        XCTAssertEqual(SessionChip.verb("close_session", outcome: .failed("no"), pending: false), "Couldn't close")
    }

    // MARK: Expanded data

    func testExpandedRowCarriesTheFullData() {
        var rec = record("w1:t64", "Image viewer", closed: "cs_iv")
        rec.prs = [.init(url: "https://github.com/o/r/pull/440", number: 440, title: "feat: viewer")]
        let input: [String: Any] = ["title": "Image viewer: caption", "prompt": "The whole prompt.\n\nSecond paragraph.", "request": "Add a viewer", "requestId": "req_1"]
        let items = SessionRowDetail.items(tool: "spawn_session", input: input, result: #"{"orchestratorId":"w1:t64","branch":"feat/iv","requestId":"req_1"}"#, outcome: .opens("w1:t64"), record: rec, tab: nil, name: "Image viewer")
        func value(_ l: String) -> String? { items.first { $0.label == l }?.value }
        XCTAssertEqual(value("Prompt"), "The whole prompt.\n\nSecond paragraph.")
        XCTAssertEqual(value("Request"), "Add a viewer")
        XCTAssertEqual(value("Title"), "Image viewer: caption")
        XCTAssertEqual(value("Branch"), "feat/iv")
        XCTAssertEqual(value("Request id"), "req_1")
        XCTAssertEqual(value("Session"), "w1:t64")
        XCTAssertNotNil(value("Result"))
        XCTAssertEqual(items.first { $0.label == "PR" }?.url, "https://github.com/o/r/pull/440")
        let failed = SessionRowDetail.items(tool: "spawn_session", input: input, result: "boom", outcome: .failed("boom"), record: nil, tab: nil, name: "x")
        XCTAssertEqual(failed.first { $0.label == "Error" }?.value, "boom")
        XCTAssertNil(failed.first { $0.label == "Result" })
    }

    func testRowsAreCollapsedUntilTheChevronOpensThem() throws {
        let store = demoStore()
        let call = SessionRowSnapshot.call("send_to_session", #"{"session":"w1:t65","prompt":"A long message the user wants shown in full when the row is opened. It runs over a couple of lines so the row grows."}"#, state: .ok, result: #"{"sent":"w1:t65"}"#)
        func height(_ expanded: Bool) throws -> CGFloat {
            let r = ImageRenderer(content: SessionChip(call: call, expanded: expanded).environment(store).frame(width: 680))
            return try XCTUnwrap(r.nsImage).size.height
        }
        XCTAssertLessThan(try height(false), try height(true))
    }
}
