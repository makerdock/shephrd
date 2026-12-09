import AppKit
import SwiftUI

/// `--render-dev <dir>`: the Developer Tools tabs and a failed-then-retried send, off screen from fixtures, then exits.
/// 0-before-send-dropped (what a failed send did before: the bubble vanished), 1-app-logs, 2-requests, 3-server-logs (one failed send traced by its request id), 4-server-logs-request (narrowed to it),
/// 5-worst-case (a 100,000-line burst of errors and a very long line), 6-send-failed, 7-send-retried.
@MainActor
enum DevSnapshot {
    private static let t0 = Date().addingTimeInterval(-90)
    private static func at(_ s: Double) -> Date { t0.addingTimeInterval(s) }
    private static let failedId = "mac-5f3a91c20b7e"

    private static func app() -> DevTrace {
        let trace = DevTrace()
        trace.append(.info, "connected to Shephrd server (remote) — events stream open", at: at(0))
        trace.append(.info, "loaded 14 Workspaces, 3 Sessions", at: at(0.4))
        trace.append(.warn, "events stream offline: The network connection was lost. (retry in 1 s)", at: at(31))
        trace.append(.warn, "send 7c1e44b0 not delivered: Could not connect to the server.", at: at(31.6))
        trace.append(.info, "events stream open", at: at(35))
        trace.append(.info, "retrying send 7c1e44b0 once", at: at(35.1))
        trace.append(.error, "error: The server ran into a problem. Try again in a moment.", at: at(52))
        trace.append(.debug, "chat page applied: agent:w1 (40 messages)", at: at(53))
        trace.append(.info, "token=sk-ant-api03-aaaaaaaaaaaaaaaaaaaa in a pasted line stays out of the log", at: at(54))
        return trace
    }

    private static func request(_ id: String, _ method: String, _ path: String, _ status: Int?, _ ms: Double, at s: Double, error: String? = nil, stream: Bool = false) -> DevTrace.Request {
        DevTrace.Request(id: id, at: at(s), method: method, path: path, status: status, ms: ms, error: error, isStream: stream)
    }

    private static func requests(_ trace: DevTrace) {
        let list: [DevTrace.Request] = [
            request("mac-0a11c0de0001", "GET", "/state", 200, 23, at: 0.2),
            request("mac-0a11c0de0002", "GET", "/workspaces/w1/agent", 200, 61, at: 0.5),
            request("mac-0a11c0de0003", "GET", "/events", 200, 0, at: 0.6, stream: true),
            request("mac-0a11c0de0004", "GET", "/workspaces/w1/attention", 200, 18, at: 12),
            request(failedId, "POST", "/workspaces/w1/agent/messages", 503, 412, at: 31.5, error: "Workspace agent is restarting"),
            request("mac-0a11c0de0006", "GET", "/state", nil, 15_002, at: 33, error: "The request timed out."),
            request("mac-8d2e66f01a42", "POST", "/workspaces/w1/agent/messages", 200, 138, at: 35.2),
            request("mac-0a11c0de0008", "GET", "/workspaces/w1/agent", 200, 74, at: 36),
            request("mac-0a11c0de0009", "GET", "/sessions/w1:s2/chat", 404, 9, at: 44, error: "Session not found"),
            request("mac-0a11c0de0010", "POST", "/agents/p4/prompt", 200, 1_840, at: 51),
        ]
        for r in list { trace.append(r) }
    }

    private static func server() -> ServerLogTail {
        func e(_ seq: Int, _ s: Double, _ level: DevLogLevel, _ text: String, _ rid: String? = nil) -> DevLogEntry {
            DevLogEntry(seq: seq, ts: at(s).timeIntervalSince1970 * 1000, level: level, text: text, requestId: rid)
        }
        return ServerLogTail(entries: [
            e(1, 0, .info, "[shephrd] listening on http://localhost:4848  (herdr socket: /root/.config/herdr/herdr.sock)"),
            e(2, 5, .info, "[stats] chat polls 41, screen reads 3, fallbacks 0"),
            e(3, 29, .info, "[workspace-agent] w1 restarting: settings changed"),
            e(4, 31.4, .error, "[chat-send] workspace agent w1 failed (409): Workspace agent is restarting", failedId),
            e(5, 31.5, .error, "[http] POST /api/workspaces/w1/agent/messages → 503 in 412 ms (request \(failedId)) — Workspace agent is restarting", failedId),
            e(6, 33, .info, "[workspace-agent] w1 MCP servers at start: shephrd ✓ composio ✓ gbrain ✓"),
            e(7, 35.2, .info, "[http] POST /api/workspaces/w1/agent/messages ok (request mac-8d2e66f01a42)", "mac-8d2e66f01a42"),
            e(8, 44, .warn, "[http] GET /api/sessions/w1:s2/chat → 404 in 9 ms (request mac-0a11c0de0009) — Session not found", "mac-0a11c0de0009"),
            e(9, 60, .info, "[stats] chat polls 88, screen reads 5, fallbacks 0"),
        ])
    }

    private static func worstCase() -> (DevTrace, ServerLogTail) {
        let trace = DevTrace()
        for i in 0..<100_000 { trace.append(.info, "poll \(i)", at: at(0)) }
        for i in 0..<120 { trace.append(.error, "error: The server ran into a problem. Try again in a moment. (\(i))", at: at(60 + Double(i) / 20)) }
        trace.append(.warn, "very long line: " + String(repeating: "GET /api/workspaces/w1/agent?cursor=0123456789abcdef&limit=40 ", count: 40), at: at(70))
        trace.append(.info, "日本語のログ 🚀 and a_very_long_unbreakable_token_" + String(repeating: "x", count: 300), at: at(70.1))
        return (trace, ServerLogTail())
    }

    private static func draw<V: View>(_ name: String, _ out: URL, width: CGFloat, height: CGFloat?, _ view: V) {
        let host = NSHostingView(rootView: view.environment(\.renderingSnapshot, true).environment(\.colorScheme, RenderAppearance.scheme))
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: height ?? 100))
        if height == nil { host.frame.size.height = host.fittingSize.height }
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }

    /// A message bubble with the row under it, the way the chat draws a send that did not arrive.
    private struct SendFixture: View {
        let store: AppStore
        let failed: Bool
        /// The behaviour before this fix, for the "before" picture: the request failed, the bubble was removed and a toast was all you got.
        var dropped = false

        var body: some View {
            VStack(alignment: .trailing, spacing: 6) {
                if dropped {
                    Text("Your message is gone from the chat.")
                        .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    Text("Could not connect to the server.")
                        .font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(Theme.raised, in: Capsule())
                }
                if !dropped { Text("ship the dev tools PR when CI is green")
                    .font(Theme.font(13))
                    .foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Theme.accent.opacity(0.28), in: RoundedRectangle(cornerRadius: 12)) }
                if dropped {
                } else if failed {
                    PendingFailedRow(messageId: "c1", paneId: "agent:w1")
                } else {
                    Label("Delivered once the server was back (sent again automatically)", systemImage: "checkmark.circle.fill")
                        .font(Theme.font(12, .medium)).foregroundStyle(Theme.ok)
                }
            }
            .environment(store)
            .padding(20)
            .frame(width: 560, alignment: .trailing)
            .background(Theme.canvas)
        }
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)

        let trace = app()
        draw("1-app-logs", out, width: 980, height: 360, DevScreen(store: store, trace: trace, tab: .app))
        requests(trace)
        draw("2-requests", out, width: 980, height: 360, DevScreen(store: store, trace: trace, tab: .requests))
        draw("3-server-logs", out, width: 980, height: 360, DevScreen(store: store, trace: trace, tail: server(), tab: .server))
        draw("4-server-logs-request", out, width: 980, height: 220, DevScreen(store: store, trace: trace, tail: server(), tab: .server, focus: failedId))
        let (burst, empty) = worstCase()
        draw("5-worst-case", out, width: 980, height: 420, DevScreen(store: store, trace: burst, tail: empty, tab: .app))

        store.pending["agent:w1"] = [ChatMessage(id: "c1", role: .user, text: "ship the dev tools PR when CI is green", ts: 1)]
        store.pendingFailed = ["c1"]
        store.pendingReason["c1"] = "Could not connect to the server."
        draw("0-before-send-dropped", out, width: 560, height: nil, SendFixture(store: store, failed: false, dropped: true))
        draw("6-send-failed", out, width: 560, height: nil, SendFixture(store: store, failed: true))
        store.pendingFailed = []
        store.pendingReason["c1"] = nil
        draw("7-send-retried", out, width: 560, height: nil, SendFixture(store: store, failed: false))
        exit(0)
    }
}
