import Observation
import XCTest
@testable import Shephrd

/// The live stream's cost on the app (docs/plans/speed.md). Every assignment to an observed store property redraws the
/// views that read it, so: a `state-patch` changes only what it carries, an unchanged state or thread is not written
/// at all, and chat text (which depended on the whole `state` through its chips) redraws only when a chip could change.
@MainActor
final class StateUpdateTests: XCTestCase {
    private func state(activity: Double = 1, name: String = "Fix login", logo: String = #"{"status":"found","url":"/l"}"#) -> Data {
        Data(#"""
        {"type":"state","state":{"herdrConnected":true,"herdrVersion":"0.9.5","updatedAt":1,"workspaces":[
          {"id":"w1","name":"one","root":"/r/one","logo":\#(logo),"closedSessions":[],
           "orchestrators":[{"id":"w1:t1","workspaceId":"w1","name":"\#(name)","leadPaneId":"w1:p1","status":"idle",
                             "needsYou":false,"lastActivityAt":\#(activity),"agents":[{"paneId":"w1:p1","kind":"claude","name":"claude","status":"idle"}],"spawned":[]}]},
          {"id":"w2","name":"two","root":"/r/two","closedSessions":[],"orchestrators":[]}]}}
        """#.utf8)
    }

    private func patch(_ workspaces: String) -> Data {
        Data(#"{"type":"state-patch","updatedAt":2,"workspaces":\#(workspaces)}"#.utf8)
    }

    private func orchestratorJSON(activity: Double, name: String = "Fix login") -> String {
        #"[{"id":"w1:t1","workspaceId":"w1","name":"\#(name)","leadPaneId":"w1:p1","status":"idle","needsYou":false,"lastActivityAt":\#(activity),"agents":[{"paneId":"w1:p1","kind":"claude","name":"claude","status":"idle"}],"spawned":[]}]"#
    }

    /// Whether reading `read` would be invalidated by running `change`.
    private func invalidates(_ read: @escaping () -> Void, by change: () -> Void) -> Bool {
        final class Flag: @unchecked Sendable { var fired = false }
        let flag = Flag()
        withObservationTracking(read) { flag.fired = true }
        change()
        return flag.fired
    }

    func testPatchReplacesOnlyTheFieldsItCarries() {
        let store = AppStore(demo: true)
        store.receive(state())
        store.receive(patch(#"[{"id":"w1","orchestrators":\#(orchestratorJSON(activity: 5)),"logo":null}]"#))
        XCTAssertEqual(store.decodeFailureCount, 0, store.decodeFailures.joined(separator: "\n"))
        let w1 = store.state!.workspaces[0]
        XCTAssertEqual(w1.orchestrators.first?.lastActivityAt, 5)
        XCTAssertNil(w1.logo, "null clears a field")
        XCTAssertEqual(w1.root, "/r/one", "fields the patch leaves out are kept")
        XCTAssertEqual(store.state!.workspaces[1].name, "two")
        XCTAssertEqual(store.state!.updatedAt, 2)
        XCTAssertEqual(store.selfCheck?.mismatches, [], "raw counts follow the patch")
    }

    func testAnUnchangedStateIsNotWritten() {
        let store = AppStore(demo: true)
        store.receive(state())
        XCTAssertFalse(invalidates({ _ = store.state }, by: { store.receive(state()) }))
        XCTAssertFalse(invalidates({ _ = store.state }, by: { store.receive(patch(#"[{"id":"w2","name":"two"}]"#)) }))
        XCTAssertTrue(invalidates({ _ = store.state }, by: { store.receive(state(activity: 9)) }))
    }

    func testAThreadIsWrittenOnlyWhenAMessageChanges() {
        let store = AppStore(demo: true)
        let m = ChatMessage(id: "m1", role: .assistant, text: "hello", ts: 1, tools: nil, prUrl: nil)
        store.merge([m], into: "p")
        XCTAssertFalse(invalidates({ _ = store.transcripts }, by: { store.merge([m], into: "p") }), "the same message again")
        var edited = m
        edited.text = "hello again"
        XCTAssertTrue(invalidates({ _ = store.transcripts }, by: { store.merge([edited], into: "p") }))
        XCTAssertEqual(store.transcripts["p"]?.map(\.text), ["hello again"])
    }

    func testChatTextIgnoresStateChangesThatNoChipShows() {
        let store = AppStore(demo: true)
        store.receive(state())
        store.trackChips()
        let text = "Asked w1:t1 to retry"
        let before = store.chatSegments(text, workspaceId: "w1")
        XCTAssertTrue(before.contains { if case .chip(let c) = $0 { return c.label == "Fix login" } else { return false } })

        // An activity time: chat text must not redraw.
        XCTAssertFalse(invalidates({ _ = store.chatSegments(text, workspaceId: "w1") }, by: {
            store.receive(patch(#"[{"id":"w1","orchestrators":\#(orchestratorJSON(activity: 7))}]"#))
            store.trackChips()
        }))
        // A rename shows in a chip: it does redraw, with the new name, even before `trackChips` runs.
        XCTAssertTrue(invalidates({ _ = store.chatSegments(text, workspaceId: "w1") }, by: {
            store.receive(patch(#"[{"id":"w1","orchestrators":\#(orchestratorJSON(activity: 7, name: "Fix signup"))}]"#))
            XCTAssertTrue(store.chatSegments(text, workspaceId: "w1").contains { if case .chip(let c) = $0 { return c.label == "Fix signup" } else { return false } })
            store.trackChips()
        }))
    }
}
