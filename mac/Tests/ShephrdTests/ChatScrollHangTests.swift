import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// Scenario C2: a 600-row chat read 3000 pt up, a reply streaming in at 40 tokens/s, then a send. On main the main thread
/// spun at 100% CPU for 11+ minutes. The test drives that and must finish in seconds.
///
/// A watchdog thread (the main thread is the one that hangs) samples the process with `sample` into `$NOMAC_OUT` and then
/// exits it, so a regression is a failed run with a trace, not an unbounded one.
@MainActor
final class ChatScrollHangTests: XCTestCase {
    private static let pane = "agent:wA"

    override func tearDown() async throws { TestWindow.closeAll() }

    private func allSubviews(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(allSubviews) }

    private func distanceFromEnd(_ scroll: NSScrollView) -> CGFloat {
        (scroll.documentView?.frame.height ?? 0) - (scroll.contentView.bounds.origin.y + scroll.contentView.bounds.height)
    }

    /// After `seconds` of the main thread not finishing the test: sample it, then exit the process.
    private func armWatchdog(seconds: Double, label: String) -> DispatchWorkItem {
        let pid = ProcessInfo.processInfo.processIdentifier
        let out = ProcessInfo.processInfo.environment["NOMAC_OUT"] ?? NSTemporaryDirectory()
        let item = DispatchWorkItem {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            let file = URL(fileURLWithPath: out).appendingPathComponent("sample-\(label).txt").path
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/sample")
            p.arguments = ["\(pid)", "5", "-file", file]
            try? p.run()
            p.waitUntilExit()
            fputs("HANG: \(label) did not finish in \(seconds)s; sampled to \(file)\n", stderr)
            exit(86)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds, execute: item)
        return item
    }

    /// `C2_SAMPLE_AT=<s>`: sample the (healthy) process once at that time, for the "after" trace.
    private func armSampleOnly(label: String) {
        guard let at = Double(ProcessInfo.processInfo.environment["C2_SAMPLE_AT"] ?? "") else { return }
        let pid = ProcessInfo.processInfo.processIdentifier
        let out = ProcessInfo.processInfo.environment["NOMAC_OUT"] ?? NSTemporaryDirectory()
        DispatchQueue.global().asyncAfter(deadline: .now() + at) {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/sample")
            p.arguments = ["\(pid)", "2", "-file", URL(fileURLWithPath: out).appendingPathComponent("sample-\(label).txt").path]
            try? p.run()
        }
    }

    func testSendingWhileReadingUpDuringAStreamDoesNotHang() throws {
        let watchdog = armWatchdog(seconds: Double(ProcessInfo.processInfo.environment["C2_WATCHDOG"] ?? "") ?? 60, label: "C2")
        defer { watchdog.cancel() }
        armSampleOnly(label: "C2-after")

        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let ws = AppStore.workspaceId(ofAgentPane: Self.pane) ?? ""
        let base = Date().timeIntervalSince1970 * 1000 - 1e7
        store.transcripts[Self.pane] = (0..<600).map { (n: Int) -> ChatMessage in
            ChatMessage(id: "m\(n)", role: n % 3 == 0 ? .user : .assistant,
                        text: "Message \(n): " + String(repeating: "Lorem ipsum dolor sit amet. ", count: 2 + n % 5), ts: base + Double(n))
        }
        store.workspaceAgents[ws] = WorkspaceAgentState(workspaceId: ws, sessionId: nil, status: .working, approval: nil, queued: 0, error: nil, lastActivityAt: nil)
        let size = NSSize(width: 900, height: 700)
        let host = NSHostingView(rootView: ChatView(paneId: Self.pane, orchestrator: nil, placeholder: "Message", hint: "").environment(store).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        RunLoop.main.run(until: Date().addingTimeInterval(1.2)); host.layoutSubtreeIfNeeded()
        let scroll = try XCTUnwrap(allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height })

        // 1. Scroll up 3000 pt.
        let y = max(0, scroll.contentView.bounds.origin.y - 3000)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
        scroll.reflectScrolledClipView(scroll.contentView)
        RunLoop.main.run(until: Date().addingTimeInterval(0.6)); host.layoutSubtreeIfNeeded()

        // 2. A reply streams at 40 tokens/s (the send lands 0.6 s in, the stream carries on), 3. the user sends.
        var live = "", n = 0
        func token() {
            n += 1; live += "token\(n) lorem ipsum dolor "
            let data = try! JSONSerialization.data(withJSONObject: ["type": "messages", "paneIds": [Self.pane], "sessionId": "s",
                "messages": [["id": "live", "role": "assistant", "text": live, "ts": 9_999_999_999_999.0, "streaming": true]]] as [String: Any])
            store.receive(data, coalescing: false)
        }
        let t0 = ContinuousClock.now
        var sent = false
        let sendAt = Double(ProcessInfo.processInfo.environment["C2_SENDAT"] ?? "") ?? 0.6
        var slowestTurn = 0.0
        var lastTick = -1
        while true {
            let t = Double((ContinuousClock.now - t0).components.seconds) + Double((ContinuousClock.now - t0).components.attoseconds) / 1e18
            if t > 3.5 { break }
            if !sent, t >= sendAt { sent = true; store.send("please keep the chat at the bottom", to: Self.pane, showIn: Self.pane) }
            if (t < sendAt || t >= sendAt + 0.3), n < Int(max(0, t - 0.1) * 40) { token() }
            if ProcessInfo.processInfo.environment["C2_TRACE"] != nil, Int(t * 20) != lastTick {
                lastTick = Int(t * 20)
                fputs(String(format: "T %.2f off=%.0f doc=%.0f gap=%.0f%@\n", t, scroll.contentView.bounds.origin.y, scroll.documentView?.frame.height ?? 0, distanceFromEnd(scroll), sent ? " sent" : ""), stderr)
            }
            let turn = ContinuousClock.now
            RunLoop.main.run(until: Date().addingTimeInterval(0.004))
            let d = ContinuousClock.now - turn
            slowestTurn = max(slowestTurn, Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18)
        }
        RunLoop.main.run(until: Date().addingTimeInterval(1)); host.layoutSubtreeIfNeeded()

        let elapsed = ContinuousClock.now - t0
        fputs("C2 finished in \(elapsed); \(Int(distanceFromEnd(scroll)))pt from the end\n", stderr)
        fputs("C2 slowest run-loop turn \(Int(slowestTurn * 1000)) ms\n", stderr)
        // On main one turn never came back. The bound is far above a healthy turn (tens of ms) and far below the watchdog.
        XCTAssertLessThan(slowestTurn, 3, "a run-loop turn must not spin in layout")
        XCTAssertLessThan(elapsed, .seconds(10))
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "a send lands at the end")
    }

    /// Back at the end by hand, the window is the newest rows again: it does not keep growing by a row per message.
    func testScrollingBackToTheEndByHandTrimsTheWindowAgain() throws {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let base = Date().timeIntervalSince1970 * 1000 - 1e7
        func msg(_ n: Int) -> ChatMessage {
            ChatMessage(id: "m\(n)", role: n % 3 == 0 ? .user : .assistant, text: "Message \(n): " + String(repeating: "Lorem ipsum dolor sit amet. ", count: 3), ts: base + Double(n))
        }
        store.transcripts[Self.pane] = (0..<400).map(msg)
        let size = NSSize(width: 900, height: 700)
        let host = NSHostingView(rootView: ChatView(paneId: Self.pane, orchestrator: nil, placeholder: "Message", hint: "").environment(store).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        func settle(_ s: Double) { RunLoop.main.run(until: Date().addingTimeInterval(s)); host.layoutSubtreeIfNeeded() }
        settle(1.2)
        let scroll = try XCTUnwrap(allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height })
        func go(_ y: CGFloat) { scroll.contentView.scroll(to: NSPoint(x: 0, y: y)); scroll.reflectScrolledClipView(scroll.contentView); settle(0.6) }
        let atEnd = { (scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.height }
        let windowed = scroll.documentView?.frame.height ?? 0
        go(atEnd() - 1500)
        // 150 messages arrive while you read: the held window keeps its first row, so it grows by all of them.
        store.transcripts[Self.pane] = (0..<550).map(msg)
        settle(0.8)
        let held = scroll.documentView?.frame.height ?? 0
        XCTAssertGreaterThan(held, windowed * 1.2, "held while reading up: the rows stay")
        go(atEnd())
        settle(1)
        let back = scroll.documentView?.frame.height ?? 0
        XCTAssertLessThan(back, held * 0.9, "back at the end by hand: the window is the newest rows again (\(Int(held)) → \(Int(back)))")
    }
}
