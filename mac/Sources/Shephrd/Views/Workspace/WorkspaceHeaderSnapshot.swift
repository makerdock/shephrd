import AppKit
import SwiftUI

/// `--render-workspace-header <dir>`: the Workspace agent tab's header (`WorkspaceHeader`) off screen, drawn in an
/// `NSHostingView` inside a borderless window that is never shown (so the buttons draw as in the app), on the demo
/// fixtures renamed to the bug report's Workspace: "Shephrd", one working Session, the demo's Needs-you cards, the
/// agent working with one message queued, and 22 MCPs · 306 skills · ⚠ 10 on the Agent tools chip.
/// Nothing is read from or written to a server or the user's layout prefs.
/// - `workspace-header.png`: 840 pt, the chat column of a normal window with the right column open.
/// - `workspace-header-narrow.png`: 600 pt, a narrow window (the actions fold to icons before the name is squeezed).
/// - `workspace-header-tight.png`: 420 pt, the last resort: icons, the chip shortens, the metadata wraps.
@MainActor
enum WorkspaceHeaderSnapshot {
    static let workspaceId = "wA"

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        if var ws = store.state?.workspaces.first(where: { $0.id == workspaceId }) {
            ws.name = "Shephrd"
            ws.profile = nil
            ws.logo = nil
            ws.root = "~/code/shephrd"
            store.state?.workspaces = [ws]
        }
        store.agentCapabilities[AgentToolsChip.workspaceAgentPane(workspaceId)] = capabilities()
        guard let ws = store.workspaces.first else { exit(1) }
        var ok = true
        ok = write(ws, width: 840, store: store, to: url.appendingPathComponent("workspace-header.png")) && ok
        ok = write(ws, width: 600, store: store, to: url.appendingPathComponent("workspace-header-narrow.png")) && ok
        ok = write(ws, width: 420, store: store, to: url.appendingPathComponent("workspace-header-tight.png")) && ok
        exit(ok ? 0 : 1)
    }

    /// "22 MCPs · 306 skills · ⚠ 10", as in the screenshot: 12 connected, 10 failed.
    static func capabilities() -> AgentCapabilities {
        let mcps = (1...22).map { AgentMcp(name: "mcp-\($0)", status: $0 <= 12 ? .connected : .failed, scope: .user) }
        return AgentCapabilities(paneId: AgentToolsChip.workspaceAgentPane(workspaceId), workspaceId: workspaceId, harness: .claude,
                                 mcps: mcps, skills: (1...306).map { AgentSkill(name: "skill-\($0)", scope: .user, enabled: true) },
                                 observedAt: Date().timeIntervalSince1970 * 1000, source: .live)
    }

    private static func write(_ ws: Workspace, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let column = DetailColumn(width: .constant(0), hidden: .constant(false), narrowOpen: .constant(false))
        let view = WorkspaceHeader(workspace: ws, inVoice: false, detail: column, total: width)
            .frame(width: width, alignment: .topLeading)
            .background(Theme.canvas)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: host.fittingSize.height))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI finish its first pass before drawing.
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        host.frame.size.height = host.fittingSize.height
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(host.bounds.width))×\(Int(host.bounds.height)) pt")
        return true
    }
}
