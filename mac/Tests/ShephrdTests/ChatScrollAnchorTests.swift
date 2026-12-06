import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The Mac hang report (0.2.0 build 311): every sample was SwiftUI re-resolving `scrollPosition(id:)` against the chat's
/// `ForEach` (`firstIndex(id:)`: build each row's ID, string-compare) on each layout pass, so a streaming reply in a long
/// transcript froze the main thread for ~1 s at a time. The chat holds no scroll-position id any more: jumps are one
/// `ScrollViewProxy.scrollTo`.
@MainActor
final class ChatScrollAnchorTests: XCTestCase {
    private static let pane = "agent:wA"

    override func tearDown() async throws { TestWindow.closeAll() }

    /// The guard: no chat view may hold a scroll-position id binding again (or a scroll-target layout, which feeds it).
    func testChatViewsHoldNoScrollPositionID() throws {
        let views = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/Shephrd/Views/Chat")
        let files = try FileManager.default.contentsOfDirectory(at: views, includingPropertiesForKeys: nil).filter { $0.pathExtension == "swift" }
        XCTAssertFalse(files.isEmpty)
        for file in files {
            let source = try String(contentsOf: file, encoding: .utf8)
            for line in source.split(separator: "\n") where !line.trimmingCharacters(in: .whitespaces).hasPrefix("//") {
                XCTAssertFalse(line.contains(".scrollPosition("), "\(file.lastPathComponent): \(line)")
                XCTAssertFalse(line.contains(".scrollTargetLayout("), "\(file.lastPathComponent): \(line)")
            }
        }
    }

    /// 600 rows and a streaming last message: each chunk's layout pass stays far under the ~1 s hang. Prints the numbers.
    func testStreamingIntoALongTranscriptLaysOutQuickly() {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let base = Date().timeIntervalSince1970 * 1000 - 1e7
        store.transcripts[Self.pane] = (0..<600).map {
            ChatMessage(id: "m\($0)", role: $0 % 3 == 0 ? .user : .assistant,
                        text: "Message \($0): " + String(repeating: "Lorem ipsum dolor sit amet. ", count: 4 + $0 % 7), ts: base + Double($0), tools: nil, prUrl: nil)
        }
        let view = ChatView(paneId: Self.pane, orchestrator: nil, placeholder: "Message", hint: "").environment(store).frame(width: 900, height: 700)
        let window = TestWindow.make(view, size: NSSize(width: 900, height: 700))
        window.contentView?.layoutSubtreeIfNeeded()
        for _ in 0..<5 { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        var ms: [Double] = []
        var streamed = ""
        for i in 0..<60 {
            streamed += "token\(i) "
            let data = try! JSONSerialization.data(withJSONObject: ["type": "messages", "paneIds": [Self.pane], "sessionId": "s",
                "messages": [["id": "live", "role": "assistant", "text": streamed, "ts": base + 1e6]]] as [String: Any])
            let t0 = ContinuousClock.now
            store.receive(data, coalescing: false)
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.001))
            window.contentView?.layoutSubtreeIfNeeded()
            let d = ContinuousClock.now - t0
            ms.append(Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15)
        }
        let s = ms.sorted()
        fputs(String(format: "ANCHOR streaming 600 msgs: n=%d p50=%.1fms p95=%.1fms max=%.1fms total=%.0fms\n", ms.count, s[s.count / 2], s[Int(Double(s.count) * 0.95)], s.last!, ms.reduce(0, +)), stderr)
        XCTAssertLessThan(s[Int(Double(s.count) * 0.95)], 500, "a streamed chunk's layout pass is a main-thread hang")
    }
}
