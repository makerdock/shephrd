import AppKit
import SwiftUI

/// `--render-floating-shell <dir>`: the whole window (`RootView`) on the demo fixtures at 1440×900, drawn in an
/// `NSHostingView` inside a borderless window that is never shown, then exits. No server; the layout prefs are a
/// scratch `UserDefaults` suite, so the app's own are never read or written.
/// - `shell-sidebar.png`: the default, the sidebar docked as an inset panel, no side chat.
/// - `shell-both-open.png`: the sidebar and the side chat panel (`SideChatPanel`, on the Workspace agent's chat) both open.
/// - `shell-overview-both-open.png`: the same on the Overview page: its own Needs-you column reflows beside the chat.
/// - `shell-left-collapsed.png`: the sidebar collapsed: the page runs edge to edge, the toggle beside the traffic lights.
/// - `shell-left-collapsed-chat.png`: collapsed with the side chat open.
/// - `shell-hover-peek.png`: collapsed, with the left-edge hover-peek open over the page (forced: nothing hovers here).
/// The traffic lights are drawn in as dots (a borderless window has none), where the hidden title bar puts them.
///
/// `--render-shell-side-chat <dir>` (#172): the same window with the real side chat mounted, the four states of the PR:
/// - `both-open.png`: the sidebar and the side chat, which shows the Workspace agent's chat (its default mount).
/// - `left-collapsed.png`: the sidebar collapsed, the page and the side chat edge to edge.
/// - `hover-peek.png`: collapsed, the hover-peek open over the page, the side chat still beside it.
/// - `worker-chat.png`: the Share links staging Project's page with one of its Workers' chats in the side panel, as
///   "Open in side chat" on a Worker row leaves it.
///
/// `--render-needs-you-floating <dir>` (#177): the floating Needs-you bar on the Workspace agent tab and the Overview:
/// - `workspace-expanded.png`: the bar expanded beside the chat (no Projects list), the side chat closed.
/// - `workspace-collapsed.png`: collapsed to its pill with the amber count at the chat's top-trailing corner.
/// - `workspace-side-chat.png`: expanded with the side chat open: content | Needs you | side chat.
/// - `workspace-collapsed-side-chat.png`: collapsed with the side chat open.
/// - `overview-expanded.png`, `overview-collapsed.png`: the Overview's bar, expanded and as the Updates header's pill.
@MainActor
enum FloatingShellSnapshot {
    static let size = NSSize(width: 1440, height: 900)

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.floating-shell"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        let layout = LayoutPrefs(defaults: defaults)

        var ok = true
        func shot(_ name: String, collapsed: Bool, chat: Bool, peek: Bool = false, overview: Bool = false) {
            layout.sidebarCollapsed = collapsed
            layout.sideChatOpen = chat
            store.showOverview = overview
            ok = write(store: store, layout: layout, peek: peek, to: out.appendingPathComponent(name)) && ok
        }
        shot("shell-sidebar.png", collapsed: false, chat: false)
        shot("shell-both-open.png", collapsed: false, chat: true)
        shot("shell-overview-both-open.png", collapsed: false, chat: true, overview: true)
        shot("shell-left-collapsed.png", collapsed: true, chat: false)
        shot("shell-left-collapsed-chat.png", collapsed: true, chat: true)
        shot("shell-hover-peek.png", collapsed: true, chat: false, peek: true)
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    static func renderSideChatAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.shell-side-chat"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        SideChatSnapshot.loadWorkerChats(into: store)
        let layout = LayoutPrefs(defaults: defaults)
        layout.sideChatOpen = true

        var ok = true
        func shot(_ name: String, collapsed: Bool, peek: Bool = false) {
            layout.sidebarCollapsed = collapsed
            ok = write(store: store, layout: layout, peek: peek, to: out.appendingPathComponent(name)) && ok
        }
        shot("both-open.png", collapsed: false)
        shot("left-collapsed.png", collapsed: true)
        shot("hover-peek.png", collapsed: true, peek: true)
        // What "Open in side chat" on the Worker's row does, minus the window opening the panel (already open here).
        store.select(tab: .project("wA:share"))
        store.openInSideChat(paneId: SideChatSnapshot.workerPane)
        store.sideChat.wantsFocus = false
        shot("worker-chat.png", collapsed: false)
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    static func renderNeedsYouAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.needs-you-floating"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        let layout = LayoutPrefs(defaults: defaults)

        var ok = true
        func shot(_ name: String, collapsed: Bool, chat: Bool, overview: Bool = false, windowSize: NSSize? = nil) {
            layout.needsYouCollapsed = collapsed
            layout.sideChatOpen = chat
            store.showOverview = overview
            ok = write(store: store, layout: layout, peek: false, size: windowSize ?? size, to: out.appendingPathComponent(name)) && ok
        }
        store.select(tab: .workspaceAgent)
        shot("workspace-expanded.png", collapsed: false, chat: false)
        shot("workspace-collapsed.png", collapsed: true, chat: false)
        shot("workspace-side-chat.png", collapsed: false, chat: true)
        shot("workspace-collapsed-side-chat.png", collapsed: true, chat: true)
        // Narrow enough that the expanded bar floats over the chat: it must stop above the composer.
        shot("workspace-floating-narrow.png", collapsed: false, chat: false, windowSize: NSSize(width: 980, height: 760))
        shot("overview-expanded.png", collapsed: false, chat: false, overview: true)
        shot("overview-collapsed.png", collapsed: true, chat: false, overview: true)
        // #181's load guard: a busy Mac in the sidebar footer and its system cards ("This Mac") in the bar, both pages.
        store.systemLoad = LoadSnapshot.fixture("busy", perCore: 0.9, thermal: "fair", freeGB: 31.5)
        store.setAttention(LoadSnapshot.cards(), for: SystemCards.scope)
        store.showOverview = false
        store.select(tab: .workspaceAgent)
        shot("workspace-system-cards.png", collapsed: false, chat: true)
        shot("workspace-system-cards-collapsed.png", collapsed: true, chat: false)
        shot("overview-system-cards.png", collapsed: false, chat: false, overview: true)
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    /// `appStorage`: the suite `@AppStorage` reads (a scratch one, so a render never touches the app's own prefs); nil
    /// keeps the default.
    static func write(store: AppStore, layout: LayoutPrefs, peek: Bool, appStorage: UserDefaults? = nil, size requestedSize: NSSize? = nil, to file: URL,
                      environment: ((AnyView) -> AnyView)? = nil) -> Bool {
        let windowSize = requestedSize ?? size
        let base = RootView()
            .defaultAppStorage(appStorage ?? .standard)
            .overlay(alignment: .topLeading) { TrafficLights().allowsHitTesting(false) }
            .environment(store)
            .environment(layout)
            .environment(\.shellPeekOpen, peek)
            .environment(\.renderingSnapshot, true)
            // `--light` after the directory renders the light appearance (Aqua redesign: both are checked).
            .environment(\.colorScheme, light ? .light : .dark)
            .frame(width: windowSize.width, height: windowSize.height)
        let view = environment?(AnyView(base)) ?? AnyView(base)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: light ? .aqua : .darkAqua)
        host.frame = NSRect(origin: .zero, size: windowSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: light ? .aqua : .darkAqua)
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI finish its first pass (and the demo's async bits) before drawing.
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(windowSize.width))×\(Int(windowSize.height)) pt")
        return true
    }

    /// `--light` on the command line: render the light appearance.
    static var light: Bool { ProcessInfo.processInfo.arguments.contains("--light") }

    /// Stand-ins for the close / minimize / zoom buttons, at the hidden title bar's position.
    private struct TrafficLights: View {
        var body: some View {
            HStack(spacing: 8) {
                Circle().fill(Color(hex: 0xFF5F57))
                Circle().fill(Color(hex: 0xFEBC2E))
                Circle().fill(Color(hex: 0x28C840))
            }
            .frame(width: 12 * 3 + 16, height: 12)
            .padding(.leading, 20)
            .padding(.top, 18)
        }
    }
}
