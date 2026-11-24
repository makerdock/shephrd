import AppKit
import SwiftUI

/// `--bench-chat <workspaceId> <out.json>`: an off-screen benchmark of a Workspace agent's chat. Loads the chat from the
/// server as the app does, hosts `ChatView` in an `NSHostingView` inside a window that is never shown (so it never takes
/// focus), and times the first layout and draw, appending a message, and loading and drawing an older page, plus the
/// process's memory footprint. Writes one JSON object and exits.
@MainActor
enum ChatBench {
    static func runAndExit(workspaceId: String, out: String) -> Never {
        var done = false
        Task { @MainActor in
            let result = await run(workspaceId: workspaceId)
            let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
            FileManager.default.createFile(atPath: out, contents: data)
            done = true
        }
        while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        exit(0)
    }

    private static func ms(_ t: CFAbsoluteTime) -> Double { ((CFAbsoluteTimeGetCurrent() - t) * 10_000).rounded() / 10 }

    private static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? (Double(info.phys_footprint) / 1_048_576 * 10).rounded() / 10 : -1
    }

    /// Lays out and draws the hosting view, the way a window's display pass would.
    private static func draw(_ host: NSView) {
        host.layoutSubtreeIfNeeded()
        // The bitmap is the bench's, not the app's: release it now, or every draw stays in the footprint.
        autoreleasepool {
            if let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) { host.cacheDisplay(in: host.bounds, to: rep) }
        }
    }

    /// Lets SwiftUI's own follow-up work (tasks, onAppear, scroll anchoring) run, then draws again.
    private static func settle(_ host: NSView, _ seconds: Double = 0.5) async {
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1e9))
        draw(host)
    }

    static func run(workspaceId: String) async -> [String: Any] {
        var r: [String: Any] = [:]
        r["footprintStartMB"] = footprintMB()
        let store = AppStore(demo: false)
        store.connection = .online
        store.state = try? await store.api.state()
        store.selectedWorkspaceId = workspaceId
        let pane = AppStore.agentPane(workspaceId)

        var t = CFAbsoluteTimeGetCurrent()
        await store.loadAgent(workspaceId: workspaceId)
        r["loadMs"] = ms(t)
        r["messagesLoaded"] = store.transcripts[pane]?.count ?? 0

        let size = NSSize(width: 900, height: 774)
        let host = NSHostingView(rootView: ChatView(paneId: pane, orchestrator: nil, placeholder: "Ask", hint: "")
            .environment(store).frame(width: size.width, height: size.height))
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host

        t = CFAbsoluteTimeGetCurrent()
        draw(host)
        r["firstLayoutMs"] = ms(t)
        await settle(host, 1)
        r["footprintAfterOpenMB"] = footprintMB()

        // Appends: what a new SSE message costs while the chat is open.
        var appends: [Double] = [], layouts: [Double] = []
        let base = (store.transcripts[pane]?.last?.ts ?? 0) + 1
        for i in 0..<5 {
            let m = ChatMessage(id: "bench-\(i)", role: .assistant,
                                text: "Bench append \(i): **status** of `w13P:t1`, see PR #18 and https://github.com/x/y/pull/18.",
                                ts: base + Double(i), tools: nil, prUrl: nil)
            t = CFAbsoluteTimeGetCurrent()
            store.merge([m], into: pane)
            host.layoutSubtreeIfNeeded()
            layouts.append(ms(t))
            draw(host)
            appends.append(ms(t))
        }
        r["appendLayoutMedianMs"] = layouts.sorted()[layouts.count / 2]
        r["appendMs"] = appends
        r["appendMedianMs"] = appends.sorted()[appends.count / 2]

        // An older page: loaded from the server and drawn (only where chats load in pages).
        t = CFAbsoluteTimeGetCurrent()
        if await store.benchOlderPage(pane) {
            r["olderPageFetchMs"] = ms(t)
            draw(host)
            r["olderPageMs"] = ms(t)
            r["messagesAfterOlderPage"] = store.transcripts[pane]?.count ?? 0
        }
        await settle(host)
        r["footprintEndMB"] = footprintMB()
        window.close()
        return r
    }
}
