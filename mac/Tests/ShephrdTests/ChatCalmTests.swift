import XCTest

/// The chat's streaming indicators stay still: a repeating animation re-ran layout every frame (and leaked into the
/// height changes of the text beside it, which bounced a chat pinned to its end).
final class ChatCalmTests: XCTestCase {
    private func source(_ name: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = root.appendingPathComponent("Sources/Shephrd/Views/\(name)")
        return try String(contentsOf: url, encoding: .utf8)
    }

    func testStreamingIndicatorsDoNotRepeat() throws {
        for file in ["Components/StreamingCaret.swift", "Components/ReasoningFold.swift"] {
            XCTAssertFalse(try source(file).contains("repeatForever"), "\(file) blinks")
        }
    }

    func testStreamingGrowthIsNeverAnimated() throws {
        XCTAssertTrue(try source("Chat/Transcript.swift").contains("transaction(value: message.text)"))
        XCTAssertTrue(try source("Components/ReasoningFold.swift").contains("transaction(value: text)"))
        XCTAssertTrue(try source("Chat/WorkBlockView.swift").contains("transaction(value: block.steps.count)"))
    }
}
