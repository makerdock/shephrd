import XCTest
@testable import Shephrd

/// Tool-result images (`ToolCall.images`): decoding, their chat media, and where the transcript draws them.
final class ToolMediaTests: XCTestCase {
    private func message(_ json: String) throws -> ChatMessage {
        try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
    }

    func testDecodesImagesAsMediaCaptionedWithTheFile() throws {
        let m = try message("""
        {"id":"w1","role":"tool","text":"","ts":1,"tools":[{"name":"Read","hint":"a.png","state":"ok",
          "detail":{"kind":"read","file":"/repo/docs/a.png"},
          "images":[{"url":"/api/media?path=%2Fx%2Fa.png","width":1200,"height":800}]}]}
        """)
        XCTAssertEqual(m.toolMedia.count, 1)
        XCTAssertEqual(m.toolMedia.first?.src, "/api/media?path=%2Fx%2Fa.png")
        XCTAssertEqual(m.toolMedia.first?.pixelWidth, 1200)
        XCTAssertTrue(m.showsOnPhone)
    }

    func testStreamingFlagDecodes() throws {
        XCTAssertEqual(try message(#"{"id":"s","role":"assistant","text":"Hel","ts":1,"streaming":true}"#).streaming, true)
        XCTAssertNil(try message(#"{"id":"s","role":"assistant","text":"Hello","ts":1}"#).streaming)
        // A flag this build can't read never costs the message.
        XCTAssertEqual(try message(#"{"id":"s","role":"assistant","text":"Hi","ts":1,"streaming":"yes"}"#).text, "Hi")
    }

    func testReasoningDecodes() throws {
        let m = try message(#"{"id":"r","role":"assistant","text":"","ts":1,"reasoning":"Let me check","streaming":true}"#)
        XCTAssertEqual(m.reasoning, "Let me check")
        XCTAssertNil(try message(#"{"id":"r","role":"assistant","text":"x","ts":1,"reasoning":7}"#).reasoning)
    }

    func testBadImagesDontDropTheToolCall() throws {
        let m = try message("""
        {"id":"w1","role":"tool","text":"","ts":1,"tools":[{"name":"Bash","hint":"ls","images":"nope"}]}
        """)
        XCTAssertEqual(m.tools?.first?.name, "Bash")
        XCTAssertTrue(m.toolMedia.isEmpty)
        // The phone shows the step itself (ToolStepsRow), image or not.
        XCTAssertTrue(m.showsOnPhone)
        XCTAssertFalse(try message(#"{"id":"w2","role":"tool","text":"","ts":1}"#).showsOnPhone)
    }

    func testTranscriptDrawsToolImagesAfterTheirWorkBlock() {
        let img = ToolImage(url: "/api/media?path=a", width: 10, height: 10)
        let tool = ChatMessage(id: "w1", role: .tool, text: "", ts: 2, tools: [
            ToolCall(name: "Grep", hint: "x"), ToolCall(name: "Read", hint: "a.png", images: [img]), ToolCall(name: "Bash", hint: "ls"),
        ])
        let items = ChatItem.build([ChatMessage(id: "u1", role: .user, text: "look", ts: 1), tool])
        guard let i = items.firstIndex(where: { if case .toolMedia = $0 { true } else { false } }) else {
            return XCTFail("no toolMedia item: \(items.map(\.id))")
        }
        guard case .work(let before) = items[i - 1] else { return XCTFail("no work block before the image") }
        XCTAssertEqual(before.steps.map(\.name), ["Grep", "Read"])
        XCTAssertTrue(items[(i + 1)...].contains { if case .work(let b) = $0 { b.steps.map(\.name) == ["Bash"] } else { false } })
    }
}
