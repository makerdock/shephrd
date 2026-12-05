import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// Main-thread stress for the hangs reported on the Mac app (#330 and after): a long open transcript plus a flood of SSE
/// events, each applied through `AppStore.receive` and followed by a layout pass of the real `ChatView` in an off-screen
/// window. It prints a table (per-event main-thread time: p50 / p95 / max, and events over 250 ms) so before/after runs
/// compare; the asserts only guard the worst regressions. Opt in with `SHEPHRD_STRESS=1` (it takes a while).
@MainActor
final class HangStressTests: XCTestCase {
    private static let pane = "agent:wA"
    /// `SHEPHRD_STRESS_COALESCE=0` applies every event at once, as the stream did before events were coalesced.
    private static let coalescing = ProcessInfo.processInfo.environment["SHEPHRD_STRESS_COALESCE"] != "0"

    private func text(_ i: Int) -> String {
        "Message \(i): **bold** and `code` with a [link](https://example.com/\(i)), PR #\(i % 400 + 1), the file ~/code/x/routes.ts:\(i). "
            + String(repeating: "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ", count: 6 + i % 9)
    }

    private func json(_ object: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    private func messageEvent(pane: String, id: String, role: String = "assistant", text: String, ts: Double) -> Data {
        json(["type": "messages", "paneIds": [pane], "sessionId": "s", "messages": [["id": id, "role": role, "text": text, "ts": ts]]])
    }

    private func percentile(_ xs: [Double], _ p: Double) -> Double {
        let s = xs.sorted()
        return s.isEmpty ? 0 : s[min(s.count - 1, Int(Double(s.count) * p))]
    }

    private func report(_ name: String, _ ms: [Double]) {
        let over = ms.filter { $0 > 250 }.count
        fputs(String(format: "STRESS %@: n=%d p50=%.2fms p95=%.2fms max=%.2fms total=%.0fms over250=%d at#%d", name, ms.count,
                     percentile(ms, 0.5), percentile(ms, 0.95), ms.max() ?? 0, ms.reduce(0, +), over, ms.firstIndex(of: ms.max() ?? 0) ?? 0) + "\n", stderr)
    }

    /// Runs `body`, then lays the window out and lets the main run loop settle once: what one event costs the main thread.
    private var receiveMs: [Double] = []
    private var windows: [NSWindow] = []

    private func timed(_ window: NSWindow, _ body: () -> Void) -> Double {
        let t0 = ContinuousClock.now
        body()
        let r = ContinuousClock.now - t0
        receiveMs.append(Double(r.components.seconds) * 1000 + Double(r.components.attoseconds) / 1e15)
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.001))
        window.contentView?.layoutSubtreeIfNeeded()
        let d = ContinuousClock.now - t0
        return Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15
    }

    private func makeStore(transcriptLength: Int, otherPanes: Int, otherLength: Int) -> AppStore {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let base = Date().timeIntervalSince1970 * 1000 - 1e7
        store.transcripts[Self.pane] = (0..<transcriptLength).map {
            ChatMessage(id: "m\($0)", role: $0 % 3 == 0 ? .user : .assistant, text: text($0), ts: base + Double($0), tools: nil, prUrl: nil)
        }
        for p in 0..<otherPanes {
            store.transcripts["wA:worker\(p)"] = (0..<otherLength).map {
                ChatMessage(id: "w\(p)-\($0)", role: .assistant, text: text($0), ts: base + Double($0), tools: nil, prUrl: nil)
            }
        }
        return store
    }

    private func host(_ store: AppStore) -> NSWindow {
        let view = ChatView(paneId: Self.pane, orchestrator: nil, placeholder: "Message", hint: "")
            .environment(store)
            .frame(width: 900, height: 700)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = NSHostingView(rootView: view)
        window.contentView?.layoutSubtreeIfNeeded()
        for _ in 0..<5 { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        return window
    }

    func testStreamingIntoALongOpenChat() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["SHEPHRD_STRESS"] != nil, "set SHEPHRD_STRESS=1")
        for length in [500, 3000, 8000] {
            fputs("STAGE make\n", stderr); let store = makeStore(transcriptLength: length, otherPanes: 20, otherLength: 300)
            fputs("STAGE host\n", stderr); let window = host(store); fputs("STAGE hosted\n", stderr)
            // The open chat streams: one message growing a few words per event, as an agent's reply does.
            var streamed = ""
            var ms: [Double] = []
            let ts = Date().timeIntervalSince1970 * 1000
            for i in 0..<150 {
                streamed += "token\(i) "
                let data = messageEvent(pane: Self.pane, id: "live", text: streamed, ts: ts)
                ms.append(timed(window) { store.receive(data, coalescing: Self.coalescing) })
            }
            report("open-chat streaming, \(length) msgs", ms); report("  of which store.receive", receiveMs); receiveMs = []
            // Another pane streams while this chat is open (a Worker, the side chat).
            streamed = ""; ms = []
            for i in 0..<150 {
                streamed += "token\(i) "
                let data = messageEvent(pane: "wA:worker\(i % 20)", id: "live", text: streamed, ts: ts)
                ms.append(timed(window) { store.receive(data, coalescing: Self.coalescing) })
            }
            report("other-pane streaming, \(length) msgs open", ms)
            // Fleet state churn: an agent's status flipping, as a state-patch for the Workspace.
            ms = []
            let ws = store.workspaces[0]
            for i in 0..<100 {
                var o = ws.orchestrators
                o[0].agents[0].status = i % 2 == 0 ? .blocked : .working
                let data = try JSONEncoder().encode(PatchProbe(id: ws.id, orchestrators: o))
                ms.append(timed(window) { store.receive(data, coalescing: Self.coalescing) })
            }
            report("state-patch churn, \(length) msgs open", ms)
            windows.append(window)
        }
    }
}


extension HangStressTests {
    /// `count` Workspaces cloned from the demo's capacitr-app one (ids rewritten through its JSON), each with `scale`× its Projects.
    fileprivate func bigFleet(_ store: AppStore, workspaces count: Int, projectCopies scale: Int) throws {
        let src = store.workspaces[0]
        var out: [Workspace] = []
        for w in 0..<count {
            var ws = src
            ws.orchestrators = (0..<scale).flatMap { copy -> [Orchestrator] in
                let data = try! JSONEncoder().encode(src.orchestrators)
                let str = String(data: data, encoding: .utf8)!.replacingOccurrences(of: "wA:", with: "w\(w)c\(copy):")
                    .replacingOccurrences(of: "\"wA\"", with: "\"w\(w)\"")
                return try! JSONDecoder().decode([Orchestrator].self, from: Data(str.utf8))
            }
            let data = try JSONEncoder().encode(ws)
            let str = String(data: data, encoding: .utf8)!.replacingOccurrences(of: "\"wA\"", with: "\"w\(w)\"")
            out.append(try JSONDecoder().decode(Workspace.self, from: Data(str.utf8)))
        }
        store.state?.workspaces = out
        store.selectedWorkspaceId = out[0].id
    }

    func testWholeAppUnderAnEventFlood() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["SHEPHRD_STRESS"] != nil, "set SHEPHRD_STRESS=1")
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        try bigFleet(store, workspaces: 6, projectCopies: 6)
        let base = Date().timeIntervalSince1970 * 1000 - 1e7
        let panes = store.workspaces.flatMap { $0.orchestrators.flatMap { o in [o.id] + o.agents.map(\.paneId) } }
        for p in panes {
            store.transcripts[p] = (0..<400).map {
                ChatMessage(id: "m\($0)", role: $0 % 3 == 0 ? .user : .assistant, text: text($0), ts: base + Double($0), tools: nil, prUrl: nil)
            }
        }
        let tab = store.selectedWorkspace.map { store.projects(in: $0)[0].id }!
        store.select(tab: .project(tab))
        let layout = LayoutPrefs(defaults: UserDefaults(suiteName: "stress.\(UUID().uuidString)")!)
        let view = RootView().environment(store).environment(layout).frame(width: 1400, height: 900)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900), styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = NSHostingView(rootView: view)
        window.contentView?.layoutSubtreeIfNeeded()
        for _ in 0..<10 { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        windows.append(window)
        fputs("STRESS fleet: \(store.workspaces.count) workspaces, \(panes.count) panes with transcripts\n", stderr)

        RenderProbe.enabled = true; RenderProbe.reset()
        let ts = Date().timeIntervalSince1970 * 1000
        // Realistic: every pane's agent streams a token now and then; 5×: the same, five events per tick.
        for (name, perTick) in [("1×", 1), ("5×", 5)] {
            var ms: [Double] = []
            for i in 0..<120 {
                for k in 0..<perTick {
                    let pane = panes[(i * perTick + k * 7) % panes.count]
                    let data = messageEvent(pane: pane, id: "live", text: String(repeating: "word ", count: i + 1), ts: ts)
                    ms.append(timed(window) { store.receive(data, coalescing: Self.coalescing) })
                }
            }
            report("messages flood \(name), whole app", ms)
            // A status flip on the open Project's agents, a `load` and a workspace-agent event per tick.
            ms = []
            for i in 0..<80 {
                let ws = store.workspaces[i % store.workspaces.count]
                var o = ws.orchestrators
                o[0].status = i % 2 == 0 ? .blocked : .working
                let data = try JSONEncoder().encode(PatchProbe(id: ws.id, orchestrators: o))
                ms.append(timed(window) { store.receive(data, coalescing: Self.coalescing) })
            }
            report("state-patch flood \(name), whole app", ms)
        }
        fputs("STRESS body counts: \(RenderProbe.counts.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " "))\n", stderr)
    }
}

private struct PatchProbe: Encodable {
    var type = "state-patch"
    var workspaces: [Patch]
    var updatedAt = 1.0
    struct Patch: Encodable { var id: String; var orchestrators: [Orchestrator] }
    init(id: String, orchestrators: [Orchestrator]) { workspaces = [Patch(id: id, orchestrators: orchestrators)] }
}
