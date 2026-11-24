import Foundation
import XCTest
@testable import Shephrd

/// The Mac call screen's glue (`CallController`): orb mapping, tool outcome and transcript mapping, the start-error
/// copy, and the demo call landing an action on the rail.
@MainActor
final class CallControllerTests: XCTestCase {
    func testOrbFollowsThePhase() {
        XCTAssertEqual(CallController.orbState(.idle, muted: false), .connecting)
        XCTAssertEqual(CallController.orbState(.connecting, muted: false), .connecting)
        XCTAssertEqual(CallController.orbState(.listening, muted: false), .listening)
        XCTAssertEqual(CallController.orbState(.userSpeaking, muted: false), .listening)
        XCTAssertEqual(CallController.orbState(.agentSpeaking, muted: false), .composing)
        XCTAssertEqual(CallController.orbState(.thinking, muted: false), .searching)
        XCTAssertEqual(CallController.orbState(.runningTool("project_state"), muted: false), .searching)
    }

    func testMutedBreathes() {
        XCTAssertEqual(CallController.orbState(.listening, muted: true), .breathing)
        XCTAssertEqual(CallController.orbState(.agentSpeaking, muted: true), .breathing)
        XCTAssertEqual(CallController.orbState(.runningTool("x"), muted: true), .breathing)
        // Joining is still joining while muted.
        XCTAssertEqual(CallController.orbState(.connecting, muted: true), .connecting)
    }

    func testToolResultMapsToOutcome() {
        let done = CallController.outcome(CallToolResult(output: "sent", action: CallAction(id: "a", label: "Sent to Share links", status: "done", at: 1)))
        XCTAssertEqual(done.output, "sent")
        XCTAssertEqual(done.actionLabel, "Sent to Share links")
        XCTAssertTrue(done.ok)

        let failed = CallController.outcome(CallToolResult(output: "no", action: CallAction(id: "b", label: "Answer the card", status: "failed", at: 1)))
        XCTAssertFalse(failed.ok)
        XCTAssertEqual(failed.actionLabel, "Answer the card")

        let read = CallController.outcome(CallToolResult(output: "3 sessions", action: nil))
        XCTAssertNil(read.actionLabel)
        XCTAssertTrue(read.ok)
    }

    func testTranscriptMapsToWireLines() {
        let at = Date(timeIntervalSince1970: 1_700_000_000.25)
        let lines = CallController.transcript([
            RealtimeLine(id: UUID(), who: .agent, text: "Hi.", at: at),
            RealtimeLine(id: UUID(), who: .user, text: "What's blocked?", at: at),
        ])
        XCTAssertEqual(lines.map(\.who), ["agent", "user"])
        XCTAssertEqual(lines.map(\.text), ["Hi.", "What's blocked?"])
        XCTAssertEqual(lines[0].at, 1_700_000_000_250)
    }

    func testNoKeyShowsThePlainMessage() {
        let body = #"{"error":"no-key","message":"OPENAI_API_KEY is not set"}"#
        let message = CallController.startErrorMessage(APIClient.APIError.http(status: 503, body: body))
        XCTAssertEqual(message, CallController.noKeyMessage)
        XCTAssertTrue(message.contains("OpenAI API key"))
        XCTAssertFalse(message.contains("503"))
    }

    func testProviderErrorShowsTheServerMessageScrubbed() {
        let body = #"{"error":"provider-error","message":"OpenAI refused ek_abc123secret"}"#
        let message = CallController.startErrorMessage(APIClient.APIError.http(status: 502, body: body))
        XCTAssertFalse(message.contains("ek_abc123secret"))
        XCTAssertTrue(message.hasPrefix("OpenAI refused"))
    }

    func testBudgetShowsTheServerSentencePlainly() {
        let sentence = "Today's call budget is used up (about $5.02 of $5.00). It resets at midnight; raise SHEPHRD_CALL_DAILY_CAP_USD in ~/.shephrd/.env to allow more."
        let body = #"{"error":"budget","message":"\#(sentence)"}"#
        XCTAssertEqual(CallController.startErrorMessage(APIClient.APIError.http(status: 429, body: body)), sentence)
    }

    func testUnknownErrorIsGeneric() {
        let message = CallController.startErrorMessage(APIClient.APIError.http(status: 500, body: "<html>stack trace</html>"))
        XCTAssertFalse(message.contains("stack"))
        XCTAssertFalse(message.contains("500"))
        XCTAssertEqual(CallController.startErrorMessage(URLError(.cannotConnectToHost)), "The call couldn't start: the Shephrd server isn't answering.")
        // An older server without the call routes answers 404 (no CallError body): say so, not "try again".
        XCTAssertEqual(CallController.startErrorMessage(APIClient.APIError.http(status: 404, body: "Cannot POST /api/calls")), CallController.callsMissingMessage)
    }

    func testClock() {
        XCTAssertEqual(CallController.clock(0), "00:00")
        XCTAssertEqual(CallController.clock(372), "06:12")
        XCTAssertEqual(CallController.clock(3725), "1:02:05")
    }

    /// The scripted demo call (fast) reaches the tool, whose action lands on the rail; End ends it.
    func testDemoCallLandsAnActionAndEnds() async throws {
        let c = CallController(demoWorkspaceId: "wA", workspaceName: "capacitr-app", rail: CallController.demoRail, speed: 20)
        XCTAssertTrue(c.isDemo)
        c.start()
        XCTAssertEqual(c.stage, .live)
        XCTAssertEqual(c.session?.maxDurationSec, 1800)
        XCTAssertEqual(c.session?.rail.needsYou.count, 2)
        let call = try XCTUnwrap(c.call)
        for _ in 0..<100 where call.actions.isEmpty {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertEqual(call.actions.map(\.label), ["Checked what's blocked"])
        XCTAssertTrue(call.actions[0].ok)
        XCTAssertTrue(c.isLive)
        c.hangUp()
        XCTAssertEqual(call.phase, .ended)
        XCTAssertFalse(c.isLive)
    }

    func testStartErrorScreen() {
        let c = CallController(demoWorkspaceId: "wA", workspaceName: "capacitr-app", rail: CallRail())
        c.showStartError(CallController.noKeyMessage)
        XCTAssertEqual(c.stage, .couldNotStart(CallController.noKeyMessage))
        XCTAssertFalse(c.isLive)
        c.start()   // already settled: nothing starts
        XCTAssertNil(c.call)
    }
}
