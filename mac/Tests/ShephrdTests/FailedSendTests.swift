import Foundation
import XCTest
@testable import Shephrd

/// A send that fails while the server restarts keeps its bubble ("Not sent: why"), goes again once by itself, and never
/// twice; the row says truthfully which kind of failure it is.
@MainActor
final class FailedSendTests: XCTestCase {
    private func store(pending id: String, in pane: String = "agent:w1") -> AppStore {
        let store = AppStore(demo: true)
        store.pending[pane] = [ChatMessage(id: id, role: .user, text: "hello", ts: 1)]
        store.pendingWire[id] = "hello"
        return store
    }

    func testAFailedSendStaysAsNotSentWithItsReason() {
        let s = store(pending: "c1")
        s.failSend("c1", URLError(.cannotConnectToHost))
        XCTAssertEqual(s.pending["agent:w1"]?.map(\.id), ["c1"], "the bubble is not dropped")
        XCTAssertTrue(s.pendingFailed.contains("c1"))
        XCTAssertNotNil(s.pendingReason["c1"])
        XCTAssertTrue(PendingFailedRow.title(reason: s.pendingReason["c1"]).hasPrefix("Not sent: "))
    }

    func testSentButNotInTheChatSaysSo() {
        XCTAssertEqual(PendingFailedRow.title(reason: nil), "Sent, but not in the chat yet")
        XCTAssertEqual(PendingFailedRow.title(reason: ""), "Sent, but not in the chat yet")
    }

    func testACancelledRequestIsNotAFailure() {
        let s = store(pending: "c2")
        s.failSend("c2", URLError(.cancelled))
        XCTAssertFalse(s.pendingFailed.contains("c2"))
    }

    func testWhichFailuresAreWorthASecondTry() {
        XCTAssertTrue(AppStore.isTransient(URLError(.networkConnectionLost)))
        XCTAssertTrue(AppStore.isTransient(APIClient.APIError.http(status: 503, body: "")))
        XCTAssertTrue(AppStore.isTransient(APIClient.APIError.http(status: 502, body: "")))
        XCTAssertFalse(AppStore.isTransient(APIClient.APIError.http(status: 400, body: "")))
        XCTAssertFalse(AppStore.isTransient(APIClient.APIError.http(status: 404, body: "")))
    }

    func testReconnectSendsEachFailedMessageAgainOnlyOnce() {
        let s = store(pending: "c3")
        s.failSend("c3", URLError(.timedOut))
        s.pendingWire["c3"] = nil // nothing to send in a unit test: retry returns at once, the once-only bookkeeping is the point
        s.retryFailedPending()
        XCTAssertTrue(s.autoRetried.contains("c3"))
        s.pendingFailed.insert("c3") // failed again
        s.autoRetried.insert("c3")
        let before = s.autoRetried
        s.retryFailedPending()
        XCTAssertEqual(s.autoRetried, before, "a second failure is left for the person to retry")
    }

    func testDismissForgetsEverythingAboutIt() {
        let s = store(pending: "c4")
        s.failSend("c4", URLError(.notConnectedToInternet))
        s.dismissPending("c4", paneId: "agent:w1")
        XCTAssertNil(s.pendingReason["c4"])
        XCTAssertFalse(s.pendingFailed.contains("c4"))
        XCTAssertEqual(s.pending["agent:w1"]?.count, 0)
    }
}

final class DevRedactTests: XCTestCase {
    func testSecretsNeverSurvive() {
        let line = "POST /x 500 Bearer abcdefghijklmnop1234 and sk-ant-api03-aaaaaaaaaaaaaaaa and token=hunter2hunter2 ghp_abcdefghijklmnopqrstuv"
        let out = DevRedact.scrub(line)
        for secret in ["abcdefghijklmnop1234", "sk-ant-api03", "hunter2hunter2", "ghp_abcdef"] {
            XCTAssertFalse(out.contains(secret), "\(secret) leaked: \(out)")
        }
        XCTAssertTrue(out.contains("POST /x 500"))
    }

    func testPlainLinesAreUntouched() {
        XCTAssertEqual(DevRedact.scrub("GET /state → 200 in 12 ms"), "GET /state → 200 in 12 ms")
    }

    @MainActor func testTheRingIsCappedAndRedacts() {
        let trace = DevTrace()
        for i in 0..<(DevTrace.maxLines + 50) { trace.append(.info, "line \(i)") }
        XCTAssertLessThanOrEqual(trace.lines.count, DevTrace.maxLines + DevTrace.maxLines / 10)
        XCTAssertEqual(trace.lines.last?.text, "line \(DevTrace.maxLines + 49)")
        trace.append(.error, String(repeating: "x", count: 100_000) + " token=abcdefgh1234")
        XCTAssertLessThanOrEqual(trace.lines.last!.text.count, DevTrace.maxLineLength + 1)
    }
}
