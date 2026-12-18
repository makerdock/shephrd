import AppKit
import SwiftUI

/// `--render-side-chat <dir>`: the right side chat panel (`SideChatPanel`) off screen at 380 pt, on the demo fixtures,
/// drawn in an `NSHostingView` inside a borderless window that is never shown (so the scroll view and composer draw as
/// in the app). Nothing is read from or written to a server; the mounts go to a scratch prefs suite, not the app's.
/// - `side-chat-supervisor.png`: the Supervisor's chat (the default mount, the Overview page's transcript).
/// - `side-chat-workspace-agent.png`: the Workspace agent's chat (a saved choice).
/// - `side-chat-worker.png`: a Worker's chat ("Show scan details on the shared signal", under Share links staging).
/// - `side-chat-picker.png`: the picker open over the Workspace agent's chat (Supervisor listed first).
/// - `side-chat-wide-table.png` (#172): a Worker's reply with an 8-column table, a long diff line and a callout: every
///   block stays inside the 380 pt panel (the table and the code scroll in their own card, faded at the trailing edge).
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
        ok = write(SideChatPanel(), store: store, to: url.appendingPathComponent("side-chat-supervisor.png")) && ok
        store.setSideChatMount(paneId: AppStore.agentPane(ws.id), workspaceId: ws.id)
        ok = write(SideChatPanel(), store: store, to: url.appendingPathComponent("side-chat-workspace-agent.png")) && ok
        store.setSideChatMount(paneId: workerPane, workspaceId: ws.id)
        ok = write(SideChatPanel(), store: store, to: url.appendingPathComponent("side-chat-worker.png")) && ok
        store.setSideChatMount(paneId: AppStore.agentPane(ws.id), workspaceId: ws.id)
        ok = write(SideChatPanel(pickerOpen: true), store: store, to: url.appendingPathComponent("side-chat-picker.png")) && ok
        store.transcripts[wideTablePane] = wideTableMessages()
        store.setSideChatMount(paneId: wideTablePane, workspaceId: ws.id)
        ok = write(SideChatPanel(), store: store, to: url.appendingPathComponent("side-chat-wide-table.png")) && ok
        UserDefaults.standard.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    static let wideTablePane = "wA:share.w3"

    /// A Worker's reply wider than the panel: an 8-column table, a diff with a long line, and a callout.
    static func wideTableMessages() -> [ChatMessage] {
        let json = #"""
        [
          {"kind": "markdown", "text": "Here are the tables I touched, with today's counts.\n\n"},
          {"kind": "ui", "source": "block", "nodes": [
            {"type": "Table", "props": {
              "title": "Tables touched by the migration",
              "columns": [
                {"key": "id", "kind": "id"}, {"key": "name"}, {"key": "ok", "kind": "bool"}, {"key": "tags", "kind": "tags"},
                {"key": "count", "kind": "number"}, {"key": "at", "label": "updated", "kind": "date"},
                {"key": "state", "kind": "status"}, {"key": "sha", "kind": "mono"}
              ],
              "rows": [
                {"cells": {"id": "9f1c2d3e-aaaa-4bbb-8ccc-0d1e2f3a4b5c", "name": "signals", "ok": true, "tags": ["core", "hot"], "count": 41208, "at": "2026-11-22", "state": "done", "sha": "0834ea1"}, "mark": "changed", "changed": ["count"]},
                {"cells": {"id": "1a2b3c4d-bbbb-4ccc-8ddd-5e6f7a8b9c0d", "name": "alerts", "ok": "yes", "tags": "{beta}", "count": 12, "at": "2026-11-21", "state": "running", "sha": "24eb866"}, "mark": "added"},
                {"cells": {"id": "r4", "name": "share_links", "ok": "t", "tags": "{}", "count": 3.5, "at": "2026-11-20", "state": "pending", "sha": "d9f3aaf"}},
                {"cells": {"id": "r9", "name": "rss_feeds", "ok": true, "tags": ["picks_only"], "count": 12, "at": "2026-11-15", "state": "done", "sha": "0011223"}}
              ]}},
            {"type": "Code", "props": {"language": "diff", "path": "server/src/db/migrations/0042_signals.sql", "code": "@@ -1,3 +1,3 @@\n-ALTER TABLE signals ADD COLUMN scan_details jsonb;\n+ALTER TABLE signals ADD COLUMN scan_details jsonb NOT NULL DEFAULT '{}'::jsonb; -- backfilled in batches of 5000\n COMMIT;"}},
            {"type": "Callout", "props": {"tone": "warning", "text": "The backfill of the 41,208 old rows runs in batches of 5,000 tonight; the share page reads the new column only after it finishes."}}
          ]}
        ]
        """#
        let rich = RichDemo.decode(json)
        let now = Date().timeIntervalSince1970 * 1000
        return [
            ChatMessage(id: "wide-q", role: .user, text: "Which tables did the migration touch?", ts: now - 120_000, tools: nil, prUrl: nil),
            ChatMessage(id: "wide-a", role: .assistant, text: "Here are the tables I touched.", ts: now - 60_000, tools: nil, prUrl: nil, rich: rich),
        ]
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
            .environment(\.colorScheme, ChatRenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = ChatRenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = ChatRenderAppearance.ns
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
