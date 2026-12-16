import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// A per-frame TRACE of the real `ChatView` in a real (off-screen) window, to put numbers on the chat's flicker and scroll
/// jumps. Test-only: it changes nothing under Sources. Every ~8 ms (a 120 Hz run-loop tick) it samples the scroll view's
/// clip offset, the document height, the gap to the end, the `chatRows` body count (`RenderProbe`) and the live
/// `ChatNSTextView`s. Writes `trace-<scenario>.csv` and `summary.md` to `SNAPSHOT_DIR` (else `NOMAC_OUT`, else /tmp/chat-trace).
///
/// Thresholds are soft (recorded in the summary) unless `CHAT_TRACE_STRICT=1`, then each is an XCTAssert.
/// What it cannot see: the display link (a TestWindow is transparent and off screen, so no frame is composited or shown),
/// so a one-frame flash of blank or half-laid-out content that only exists between a layer commit and the screen is invisible
/// here; it sees what AppKit/SwiftUI have laid out at each run-loop tick, which is where an offset write or a height change
/// shows up.
@MainActor
final class ChatScrollTraceTests: XCTestCase {
    private static let pane = "agent:wA"
    private static let ws = "wA"
    private let strict = ProcessInfo.processInfo.environment["CHAT_TRACE_STRICT"] == "1"

    override func tearDown() async throws { TestWindow.closeAll() }

    // MARK: harness

    struct Frame {
        var t: Double, offset: CGFloat, docH: CGFloat, viewport: CGFloat, gap: CGFloat
        var chatRows: Int, textViews: Int, event: String
    }

    struct Result {
        var name: String
        var frames: [Frame]
        var notes: [String: String] = [:]
    }

    private func outDir() -> URL {
        let env = ProcessInfo.processInfo.environment
        let d = env["SNAPSHOT_DIR"] ?? env["NOMAC_OUT"] ?? "/tmp/chat-trace"
        try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
        return URL(fileURLWithPath: d)
    }

    private func allSubviews(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(allSubviews) }

    private func thread(count: Int) -> [ChatMessage] {
        let base = Date().timeIntervalSince1970 * 1000 - 1e7
        return (0..<count).map { n in
            ChatMessage(id: "m\(n)", role: n % 3 == 0 ? .user : .assistant,
                        text: "Message \(n): " + String(repeating: "Lorem ipsum dolor sit amet. ", count: 2 + n % 5), ts: base + Double(n))
        }
    }

    final class Rig {
        let store: AppStore
        let host: NSHostingView<AnyView>
        let scroll: NSScrollView
        var live = ""
        var tokenN = 0
        init(store: AppStore, host: NSHostingView<AnyView>, scroll: NSScrollView) { self.store = store; self.host = host; self.scroll = scroll }
    }

    private func settle(_ host: NSView, _ s: Double) {
        RunLoop.main.run(until: Date().addingTimeInterval(s))
        host.layoutSubtreeIfNeeded()
    }

    private func makeRig(count: Int, height: CGFloat = 700, status: WorkspaceAgentStatus = .working) throws -> Rig {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.transcripts[Self.pane] = thread(count: count)
        store.workspaceAgents[Self.ws] = WorkspaceAgentState(workspaceId: Self.ws, sessionId: nil, status: status, approval: nil, queued: 0, error: nil, lastActivityAt: nil)
        let size = NSSize(width: 900, height: height)
        let host = NSHostingView(rootView: AnyView(ChatView(paneId: Self.pane, orchestrator: nil, placeholder: "Message", hint: "")
            .environment(store).frame(width: size.width, height: size.height)))
        _ = TestWindow.make(host: host, size: size)
        settle(host, 1.2)
        guard let scroll = allSubviews(host).compactMap({ $0 as? NSScrollView }).max(by: { $0.frame.height < $1.frame.height }) else {
            throw XCTSkip("no NSScrollView found in the hosted ChatView")
        }
        return Rig(store: store, host: host, scroll: scroll)
    }

    private func scrollBy(_ rig: Rig, up: CGFloat) {
        let y = max(0, rig.scroll.contentView.bounds.origin.y - up)
        rig.scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
        rig.scroll.reflectScrolledClipView(rig.scroll.contentView)
        settle(rig.host, 0.6)
    }

    private func streamToken(_ rig: Rig) {
        rig.tokenN += 1
        rig.live += "token\(rig.tokenN) lorem ipsum dolor "
        let data = try! JSONSerialization.data(withJSONObject: ["type": "messages", "paneIds": [Self.pane], "sessionId": "s",
            "messages": [["id": "live", "role": "assistant", "text": rig.live, "ts": 9_999_999_999_999.0, "streaming": true]]] as [String: Any])
        rig.store.receive(data, coalescing: false)
    }

    /// Samples every ~1/120 s for `duration`, firing `events` (time, label, action) on the first frame at or after their time.
    private func trace(_ name: String, _ rig: Rig, duration: Double, events: [(Double, String, () -> Void)]) -> Result {
        var frames: [Frame] = []
        var pending = events.sorted { $0.0 < $1.0 }
        RenderProbe.reset(); RenderProbe.enabled = true
        // Text-storage edits (any NSTextStorage) and the characters they touched: what the streamed-text path costs per token.
        var edits = 0, editedChars = 0
        let obs = NotificationCenter.default.addObserver(forName: NSTextStorage.didProcessEditingNotification, object: nil, queue: nil) { n in
            guard let ts = n.object as? NSTextStorage else { return }
            MainActor.assumeIsolated { edits += 1; editedChars += ts.editedRange.length }
        }
        defer { NotificationCenter.default.removeObserver(obs) }
        let start = ContinuousClock.now
        var next = 0.0
        while true {
            let el = ContinuousClock.now - start
            let t = Double(el.components.seconds) + Double(el.components.attoseconds) / 1e18
            if t > duration { break }
            var label = ""
            while let e = pending.first, e.0 <= t { pending.removeFirst(); e.2(); label += (label.isEmpty ? "" : "+") + e.1 }
            // Let the run loop turn once (SwiftUI's update and the CA commit run on its observers), then read.
            RunLoop.main.run(until: Date().addingTimeInterval(0.002))
            let clip = rig.scroll.contentView.bounds
            let doc = rig.scroll.documentView?.frame.height ?? 0
            let tv = allSubviews(rig.host).filter { $0 is ChatNSTextView }.count
            frames.append(Frame(t: t, offset: clip.origin.y, docH: doc, viewport: clip.height, gap: doc - clip.origin.y - clip.height,
                                chatRows: RenderProbe.counts["chatRows", default: 0], textViews: tv, event: label))
            next += 1.0 / 120
            let wait = next - (Double((ContinuousClock.now - start).components.seconds) + Double((ContinuousClock.now - start).components.attoseconds) / 1e18)
            if wait > 0 { RunLoop.main.run(until: Date().addingTimeInterval(wait)) }
        }
        RenderProbe.enabled = false
        return Result(name: name, frames: frames, notes: ["textEdits": "\(edits)", "editedChars": "\(editedChars)"])
    }

    private func writeCSV(_ r: Result) {
        var s = "t,offset,docHeight,viewport,gapToEnd,chatRowsBodies,textViews,event\n"
        for f in r.frames {
            s += String(format: "%.4f,%.2f,%.2f,%.1f,%.2f,%d,%d,%@\n", f.t, f.offset, f.docH, f.viewport, f.gap, f.chatRows, f.textViews, f.event)
        }
        try? s.write(to: outDir().appendingPathComponent("trace-\(r.name).csv"), atomically: true, encoding: .utf8)
    }

    // MARK: metrics

    struct Metrics {
        var maxRawDelta: CGFloat = 0          // max |Δoffset| over every frame pair
        var maxResidual: CGFloat = 0          // max |Δoffset − ΔdocHeight| (while following the offset should track growth exactly)
        var maxGap: CGFloat = 0
        var framesGapOver1 = 0
        var pausedDelta: CGFloat = 0          // max |offset − offset at start|
        var bodies = 0
        var frames = 0
    }

    /// `skip`: frames within this many seconds after an event labelled `intended` are excluded from the jump numbers.
    private func metrics(_ r: Result, intendedAfter: Double? = nil, window: Double = 0.7) -> Metrics {
        var m = Metrics()
        let f = r.frames
        m.frames = f.count
        guard f.count > 1 else { return m }
        let o0 = f[0].offset
        for i in 1..<f.count {
            let inIntended = intendedAfter.map { f[i].t >= $0 && f[i].t < $0 + window } ?? false
            let dOff = f[i].offset - f[i - 1].offset
            let dDoc = f[i].docH - f[i - 1].docH
            if !inIntended {
                m.maxRawDelta = max(m.maxRawDelta, abs(dOff))
                m.maxResidual = max(m.maxResidual, abs(dOff - dDoc))
                m.maxGap = max(m.maxGap, f[i].gap)
                if f[i].gap > 1 { m.framesGapOver1 += 1 }
            }
            m.pausedDelta = max(m.pausedDelta, abs(f[i].offset - o0))
        }
        m.bodies = f.last!.chatRows - f.first!.chatRows
        return m
    }

    // MARK: scenarios

    private func scenarioA() throws -> (Result, Metrics, Int) {
        let rig = try makeRig(count: 600)
        var ev: [(Double, String, () -> Void)] = []
        let rate = 40.0, seconds = 4.0
        for i in 0..<Int(rate * seconds) { ev.append((0.2 + Double(i) / rate, i == 0 ? "stream-start" : "", { self.streamToken(rig) })) }
        let burstAt = 0.2 + seconds + 0.3
        ev.append((burstAt, "burst-40", { for _ in 0..<40 { self.streamToken(rig) } }))
        let r = trace("A-following-stream", rig, duration: burstAt + 1.2, events: ev)
        return (r, metrics(r), rig.tokenN)
    }

    private func scenarioB() throws -> (Result, Metrics, Int) {
        let rig = try makeRig(count: 600)
        scrollBy(rig, up: 2500)
        var ev: [(Double, String, () -> Void)] = []
        for i in 0..<160 { ev.append((0.1 + Double(i) / 40, i == 0 ? "stream-start" : "", { self.streamToken(rig) })) }
        ev.append((4.4, "burst-40", { for _ in 0..<40 { self.streamToken(rig) } }))
        let r = trace("B-paused-stream", rig, duration: 5.6, events: ev)
        return (r, metrics(r), rig.tokenN)
    }

    private func scenarioC(scrolledUp: Bool) throws -> (Result, Metrics, Int) {
        let rig = try makeRig(count: 600)
        if scrolledUp { scrollBy(rig, up: 3000) }
        var ev: [(Double, String, () -> Void)] = []
        for i in 0..<40 { ev.append((0.1 + Double(i) / 40, i == 0 ? "stream-start" : "", { self.streamToken(rig) })) }
        let sendAt = 0.6
        ev.append((sendAt, "send", { rig.store.send("please keep the chat at the bottom", to: Self.pane, showIn: Self.pane) }))
        for i in 0..<40 { ev.append((sendAt + 0.3 + Double(i) / 40, "", { self.streamToken(rig) })) }
        let r = trace(scrolledUp ? "C2-send-scrolled-up" : "C1-send-from-bottom", rig, duration: 3.5, events: ev)
        // The send's own scroll (a glide or jump to the end) is intended: its first 0.7 s are excluded from the jump numbers.
        var m = metrics(r, intendedAfter: sendAt)
        // After it settles, how far from the end is it (the thing that matters)?
        let tail = r.frames.filter { $0.t > sendAt + 1.2 }
        m.maxGap = tail.map(\.gap).max() ?? m.maxGap
        m.framesGapOver1 = tail.filter { $0.gap > 1 }.count
        return (r, m, rig.tokenN)
    }

    private func scenarioD() throws -> (Result, Metrics, Int) {
        let rig = try makeRig(count: 600)
        var ev: [(Double, String, () -> Void)] = []
        for i in 0..<160 { ev.append((0.1 + Double(i) / 40, i == 0 ? "stream-start" : "", { self.streamToken(rig) })) }
        ev.append((2.0, "approval-card", {
            rig.store.workspaceAgents[Self.ws] = WorkspaceAgentState(workspaceId: Self.ws, sessionId: nil, status: .working,
                approval: AgentApproval(id: "ap1", question: "Run the migration on production?", detail: "This will alter 3 tables.",
                                        options: [PromptOption(key: "1", label: "Yes"), PromptOption(key: "2", label: "No")]),
                queued: 0, error: nil, lastActivityAt: nil)
        }))
        ev.append((3.2, "approval-gone", {
            rig.store.workspaceAgents[Self.ws] = WorkspaceAgentState(workspaceId: Self.ws, sessionId: nil, status: .working, approval: nil, queued: 0, error: nil, lastActivityAt: nil)
        }))
        let r = trace("D-card-mid-stream", rig, duration: 4.5, events: ev)
        return (r, metrics(r), rig.tokenN)
    }

    /// New rows crossing the tail / lazy boundary: after each appended row the one at index count-16 leaves the tail block for
    /// the lazy stack. A row "rebuilt" is one whose text view (found by its message text) is a different instance than before.
    private func scenarioE() throws -> (Result, Metrics, [String: String]) {
        let rig = try makeRig(count: 80, height: 1500, status: .idle)
        func views() -> [String: ChatNSTextView] {
            var d: [String: ChatNSTextView] = [:]
            for v in allSubviews(rig.host) { if let t = v as? ChatNSTextView, let k = Self.key(t.string) { d[k] = t } }
            return d
        }
        var held = views()           // strong refs so an instance id is never reused
        var rebuilt = 0, checked = 0, gone = 0
        var all: [Frame] = []
        let base = Date().timeIntervalSince1970 * 1000
        let added = 24
        for i in 0..<added {
            var msgs = rig.store.transcripts[Self.pane] ?? []
            msgs.append(ChatMessage(id: "new\(i)", role: .assistant, text: "Message new\(i): " + String(repeating: "fresh row text. ", count: 3), ts: base + Double(i)))
            rig.store.merge(msgs, into: Self.pane)
            let r = trace("E-tmp", rig, duration: 0.45, events: [])
            all += r.frames.map { var f = $0; f.t += Double(i) * 0.45; f.event = ""; return f }
            all[all.count - r.frames.count].event = "row-\(i)"
            let now = views()
            for (k, old) in held where k != Self.key("Message new\(i)") {
                guard let cur = now[k] else { gone += 1; continue }   // scrolled out of the lazy stack's built range
                checked += 1
                if cur !== old { rebuilt += 1 }
            }
            for (k, v) in now { held[k] = v }
        }
        let r = Result(name: "E-tail-boundary", frames: all)
        return (r, metrics(r), ["rows added": "\(added)", "row-view comparisons (kept)": "\(checked)", "rebuilt (new instance)": "\(rebuilt)",
                                "dropped from the hierarchy (lazy)": "\(gone)", "rebuilt per new row": String(format: "%.2f", Double(rebuilt) / Double(added))])
    }

    private static func key(_ s: String) -> String? {
        guard s.hasPrefix("Message ") else { return nil }
        return String(s.prefix { $0 != ":" })
    }

    // MARK: the test

    func testTraceAllScenarios() throws {
        var md = "# Chat scroll trace (baseline)\n\nSteady state of the real `ChatView` hosted in a `TestWindow`, sampled every ~8 ms (CSV per scenario next to this file).\n\n"
        var verdicts: [String] = []
        func check(_ ok: Bool, _ msg: String) { if !ok { verdicts.append(msg) }; if strict { XCTAssertTrue(ok, msg) } }
        func f(_ x: CGFloat) -> String { String(format: "%.2f", x) }

        let (a, am, aTok) = try scenarioA(); writeCSV(a)
        let aPerTok = Double(am.bodies) / Double(aTok)
        md += "## A. Following at the bottom, 600 rows, streaming 160 tokens at 40/s + a 40-token burst\n"
        md += "- frames: \(am.frames); max |Δoffset| (raw): \(f(am.maxRawDelta)) pt\n- max |Δoffset − ΔdocHeight| (a jump that is not growth being followed): \(f(am.maxResidual)) pt\n"
        md += "- text-storage edits: \(a.notes["textEdits"] ?? "?"), characters edited: \(a.notes["editedChars"] ?? "?") (for \(aTok) tokens)\n"
        md += "- max gap-to-end: \(f(am.maxGap)) pt; frames with gap > 1 pt: \(am.framesGapOver1)\n- chatRows body evals: \(am.bodies) for \(aTok) tokens = \(String(format: "%.2f", aPerTok)) per token\n\n"
        check(am.maxResidual <= 1, "A: offset jump \(f(am.maxResidual)) pt > 1")
        check(am.maxGap <= 1, "A: gap-to-end \(f(am.maxGap)) pt > 1 while following (\(am.framesGapOver1) frames)")
        check(aPerTok <= 1, "A: \(String(format: "%.2f", aPerTok)) body evals per token > 1")

        let (b, bm, bTok) = try scenarioB(); writeCSV(b)
        md += "## B. Reader scrolled up 2500 pt (paused), same stream\n"
        md += "- paused offset max drift from its start: \(f(bm.pausedDelta)) pt; max |Δoffset| per frame: \(f(bm.maxRawDelta)) pt\n"
        md += "- chatRows body evals: \(bm.bodies) for \(bTok) tokens = \(String(format: "%.2f", Double(bm.bodies) / Double(bTok))) per token\n\n"
        check(bm.pausedDelta == 0, "B: paused offset moved \(f(bm.pausedDelta)) pt")

        // CHAT_TRACE_SKIP=C2 skips the scrolled-up send, which never finished on main (main thread at 100% CPU for 11 min).
        let skip = (ProcessInfo.processInfo.environment["CHAT_TRACE_SKIP"] ?? "").split(separator: ",").map(String.init)
        for up in [false, true] where !(up && skip.contains("C2")) {
            let (c, cm, _) = try scenarioC(scrolledUp: up); writeCSV(c)
            md += "## C\(up ? "2" : "1"). Send from \(up ? "3000 pt scrolled up" : "the bottom") (tokens streaming before and after)\n"
            md += "- outside the send's first 0.7 s: max |Δoffset| \(f(cm.maxRawDelta)) pt, max |Δoffset − ΔdocHeight| \(f(cm.maxResidual)) pt\n"
            let sendFrames = c.frames.filter { $0.t >= 0.6 && $0.t < 1.3 }
            let sendJump = zip(sendFrames, sendFrames.dropFirst()).map { abs($1.offset - $0.offset) }.max() ?? 0
            md += "- during the send (0.7 s, intended scroll): max per-frame |Δoffset| \(f(sendJump)) pt\n"
            md += "- settled (>1.2 s after the send): max gap-to-end \(f(cm.maxGap)) pt, frames with gap > 1 pt: \(cm.framesGapOver1)\n\n"
            check(cm.maxResidual <= 1, "C\(up ? 2 : 1): offset jump \(f(cm.maxResidual)) pt > 1 outside the send")
            check(cm.maxGap <= 1, "C\(up ? 2 : 1): settled gap \(f(cm.maxGap)) pt > 1")
        }

        let (d, dm, dTok) = try scenarioD(); writeCSV(d)
        let cardFrames = d.frames.filter { $0.t >= 2.0 && $0.t < 2.8 }
        let cardJump = zip(cardFrames, cardFrames.dropFirst()).map { abs($1.offset - $0.offset - ($1.docH - $0.docH)) }.max() ?? 0
        md += "## D. Approval card appears at 2.0 s and goes at 3.2 s mid-stream (Workspace agent)\n"
        md += "- max |Δoffset − ΔdocHeight| overall: \(f(dm.maxResidual)) pt (the 0.8 s after the card appears: \(f(cardJump)) pt)\n"
        md += "- max gap-to-end: \(f(dm.maxGap)) pt; frames with gap > 1 pt: \(dm.framesGapOver1)\n"
        md += "- chatRows body evals: \(dm.bodies) for \(dTok) tokens + 2 card changes = \(String(format: "%.2f", Double(dm.bodies) / Double(dTok))) per token\n\n"
        check(dm.maxResidual <= 1, "D: offset jump \(f(dm.maxResidual)) pt > 1")
        check(dm.maxGap <= 1, "D: gap \(f(dm.maxGap)) pt > 1 (\(dm.framesGapOver1) frames)")

        let (e, em, en) = try scenarioE(); writeCSV(e)
        md += "## E. 24 rows appended one by one past the tail/lazy boundary (ChatWindow.tailRows = \(ChatWindow.tailRows)), 1500 pt viewport\n"
        for k in ["rows added", "row-view comparisons (kept)", "rebuilt (new instance)", "dropped from the hierarchy (lazy)", "rebuilt per new row"] { md += "- \(k): \(en[k] ?? "?")\n" }
        md += "- max |Δoffset − ΔdocHeight|: \(f(em.maxResidual)) pt; max gap-to-end: \(f(em.maxGap)) pt; frames with gap > 1 pt: \(em.framesGapOver1)\n\n"
        check((en["rebuilt (new instance)"] ?? "0") == "0", "E: \(en["rebuilt (new instance)"] ?? "?") rows rebuilt at the boundary")
        check(em.maxResidual <= 1, "E: offset jump \(f(em.maxResidual)) pt > 1")
        check(em.maxGap <= 1, "E: gap \(f(em.maxGap)) pt > 1")

        md += "## Verdict (thresholds: jump ≤ 1 pt, gap ≤ 1 pt following, paused drift 0, ≤ 1 body eval/token, no row rebuilt)\n"
        md += verdicts.isEmpty ? "- All thresholds met on this code.\n" : verdicts.map { "- EXCEEDED: \($0)\n" }.joined()
        md += "\n## What this harness can and cannot see\n"
        md += """
        - Sees: the scroll view's clip offset, document height and gap to the end at each ~8 ms run-loop tick, so every offset write and \
        height change SwiftUI/AppKit has applied between ticks; `chatRows` body evaluations (the `RenderProbe` in `ChatTranscriptRows`, the one view probed — \
        row and text-view updates below it are not counted); which `ChatNSTextView` instances exist, to tell a rebuilt row from a kept one.
        - Cannot see: the real display link. The window is transparent and off screen (`TestWindow`), so no frame is composited or shown; \
        a flicker that only exists between layer commits (a one-frame blank, a half-drawn text layer, a cross-fade) is invisible. Two writes inside \
        one run-loop turn (an offset set and set back before the tick) are also invisible. Wall-clock ticks are not vsync-aligned, and a slow layout pass \
        drops samples (see frame counts and `t` in the CSVs). A number here that is clean does not prove the screen is calm; one that is not clean is real.\n
        """
        try md.write(to: outDir().appendingPathComponent("summary.md"), atomically: true, encoding: .utf8)
        fputs(md, stderr)
    }
}
