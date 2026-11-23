import Foundation
import XCTest
@testable import Shephrd

/// `ChatMessage.ack`: the Workspace agent's acknowledgment of a message you sent, and the line the chat draws for it.
final class MessageAckTests: XCTestCase {
    func decode(_ json: String) throws -> ChatMessage {
        try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
    }

    func testDecodesAToolsOnlyAck() throws {
        let m = try decode(#"{"id":"q1","role":"user","text":"a function call would work","ts":1,"ack":{"state":"done","kind":"sent","targets":[{"ref":"wH:tCP","label":"Feedback tool"}]}}"#)
        XCTAssertEqual(m.ack, MessageAck(state: .done, kind: .sent, targets: [AckTarget(ref: "wH:tCP", label: "Feedback tool")]))
        XCTAssertEqual(m.ack?.lineVerb, "Sent to")
    }

    func testMessagesWithoutAckOrWithAnOddOneStillDecode() throws {
        XCTAssertNil(try decode(#"{"id":"a","role":"assistant","text":"hi","ts":1}"#).ack)
        // A future shape this build can't read costs the ack, never the message.
        let odd = try decode(#"{"id":"u","role":"user","text":"hi","ts":1,"ack":{"kind":"sent"}}"#)
        XCTAssertEqual(odd.text, "hi")
        XCTAssertNil(odd.ack)
        let future = try decode(#"{"id":"u","role":"user","text":"hi","ts":1,"ack":{"state":"queued","kind":"merged"}}"#)
        XCTAssertEqual(future.ack?.state, .unknown)
        XCTAssertNil(future.ack?.lineVerb)
    }

    func testLineOnlyForADoneTurnWithoutText() {
        let isSession: (String) -> Bool = { $0 == "wH:tCP" }
        let target = AckTarget(ref: "wH:tCP", label: "Feedback tool")
        // Open tab: written as its id, which the chat draws as a chip.
        XCTAssertEqual(AckLine.text(MessageAck(state: .done, kind: .sent, targets: [target]), isSession: isSession), "👍 Sent to wH:tCP")
        XCTAssertEqual(AckLine.text(MessageAck(state: .done, kind: .started, targets: [target]), isSession: isSession), "👍 Started wH:tCP")
        // Closed tab: by name.
        XCTAssertEqual(AckLine.text(MessageAck(state: .done, kind: .sent, targets: [target]), isSession: { _ in false }), "👍 Sent to Feedback tool")
        XCTAssertEqual(AckLine.text(MessageAck(state: .done, kind: .noted), isSession: isSession), "👍 Noted")
        // A text reply needs no line, nor does a turn still running or one that failed.
        XCTAssertNil(AckLine.text(MessageAck(state: .done, kind: .replied), isSession: isSession))
        XCTAssertNil(AckLine.text(MessageAck(state: .working, kind: .sent, targets: [target]), isSession: isSession))
        XCTAssertNil(AckLine.text(MessageAck(state: .error, kind: .noted, error: "API Error"), isSession: isSession))
    }
}
