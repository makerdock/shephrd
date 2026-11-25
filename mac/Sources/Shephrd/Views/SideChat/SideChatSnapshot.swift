import AppKit
import SwiftUI

/// `--render-side-chat <dir>`: the right side chat panel (`SideChatPanel`) off screen at 380 pt, on the demo fixtures,
/// drawn in an `NSHostingView` inside a borderless window that is never shown (so the scroll view and composer draw as
/// in the app). Nothing is read from or written to a server; the mounts go to a scratch prefs suite, not the app's.
/// - `side-chat-workspace-agent.png`: the Workspace agent's chat (the default mount).
/// - `side-chat-worker.png`: a Worker's chat ("Show scan details on the shared signal", under Share links staging).
/// - `side-chat-picker.png`: the picker open over the Workspace agent's chat.
@MainActor
enum SideChatSnapshot {
    static let size = NSSize(width: 380, height: 760)
    static let workerPane = "wA:share.w2"

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render-side-chat"
        UserDefaults.standard.removePersistentDomain(forName: suite)
        let prefs = UserDefaults(suiteName: suite) ?? .standard
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        store.connection = .demo
        loadWorkerChats(into: store)
        guard let ws = store.selectedWorkspace else { exit(1) }
        var ok = true
        ok = write(SideChatPanel(), store: store, to: url.appendingPathComponent("side-chat-workspace-agent.png")) && ok
        store.setSideChatMount(paneId: workerPane, workspaceId: ws.id)
        ok = write(SideChatPanel(), store: store, to: url.appendingPathComponent("side-chat-worker.png")) && ok
        store.setSideChatMount(paneId: AppStore.agentPane(ws.id), workspaceId: ws.id)
        ok = write(SideChatPanel(pickerOpen: true), store: store, to: url.appendingPathComponent("side-chat-picker.png")) && ok
        UserDefaults.standard.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    /// The demo Workers' conversations are in `workers` (the Subagents sheet's source); the chat reads `transcripts`.
    static func loadWorkerChats(into store: AppStore) {
        for w in store.workers.values.flatMap({ $0 }) where store.transcripts[w.paneId] == nil {
            if let m = w.messages { store.transcripts[w.paneId] = m } else if let t = w.terminal { store.terminals[w.paneId] = t }
        }
    }

    private static func write(_ panel: SideChatPanel, store: AppStore, to file: URL) -> Bool {
        let view = panel
            .frame(width: size.width, height: size.height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI finish its first passes (the chat scrolls to its end) before drawing.
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(host.bounds.width))×\(Int(host.bounds.height)) pt")
        return true
    }
}
