import AppKit
import SwiftUI

/// One Shephrd window on one server. The server comes from the window's scene storage (a relaunch puts it back), else
/// the `WindowRequest` it was opened with (⌘N, "Open <server> in New Window", a notification), else the server of the
/// window used last. The store is the registry's one for that server, shared with every other window on it; the switcher
/// moves only this window (`WindowServerActions`). Its sidebar / side chat layout is its own (`LayoutPrefs`).
struct ServerWindow: View {
    @Environment(StoreRegistry.self) private var registry
    var request: WindowRequest?

    /// A fresh install, or client mode with no paired server: onboarding instead of a server (`MacModeView`). No store is
    /// made for it, so nothing reaches any server until a mode is chosen.
    var body: some View {
        if registry.needsOnboarding {
            MacModeView()
                .frame(minWidth: 1180, minHeight: 720)
                .appAppearance()
                .navigationTitle("Shephrd")
                .onOpenURL { [registry] url in
                    if url.host?.lowercased() == "pair", let link = ServerPairLink(url) { registry.pendingPairLink = link }
                }
        } else {
            ServerWindowContent(request: request)
        }
    }
}

/// A window on its server (`ServerWindow` once a mode is chosen).
struct ServerWindowContent: View {
    @Environment(StoreRegistry.self) private var registry
    @Environment(\.openWindow) private var openWindow
    var request: WindowRequest?
    /// The server this window shows, across relaunches (empty until the window first appears).
    @SceneStorage("shephrd.window.serverId") private var savedServer = ""
    @State private var windowId = UUID()
    @State private var layout = LayoutPrefs()

    private var serverId: String {
        registry.windowServers[windowId] ?? registry.resolve(!savedServer.isEmpty ? savedServer : (request?.serverId ?? registry.lastServer))
    }

    var body: some View {
        let id = serverId
        let store = registry.store(for: id)
        let actions = WindowServerActions(
            serverId: id,
            switchTo: { [registry, windowId] in registry.move(windowId, to: $0) },
            openInNewWindow: { [openWindow] in openWindow(value: WindowRequest(serverId: $0)) }
        )
        // A stable container: the window's lifecycle (register, the NSWindow reader) stays put while the page inside is
        // replaced on a server switch.
        ZStack {
            RootView()
                // The Playbook sheet: from the Workspace header, the menu (⇧⌘P) or `--playbook`.
                .modifier(PlaybookSheetPresenter())
                // A chat image's full-size viewer (ChatMediaViews.swift), over the whole window.
                .overlay { ChatMediaViewerOverlay() }
                // The store goes in *inside* the page's identity: a page on its way out after a switch keeps the store it
                // was drawn for, instead of reading the new server's store with the old server's Workspaces (it asked the
                // new server for the old one's logos).
                .environment(store)
                .environment(\.windowServer, actions)
                // A new server is a new page: no scroll position, popover or sheet carries over from the old one.
                .id(id)
                // Aqua redesign: the new server's page fades up (`PageSwap` on the container below).
        }
            .modifier(PageSwap(route: id))
            .environment(layout)
            .focusedSceneValue(\.appStore, store)
            .focusedSceneValue(\.windowLayout, layout)
            .focusedSceneValue(\.windowServer, actions)
            // The title bar is hidden, but the Window menu, Mission Control and ⌘` name the server.
            .navigationTitle("Shephrd — \(store.serverName)")
            .background(WindowReader(
                attached: { [registry, windowId] in registry.attach(windowId, $0) },
                becameKey: { [registry, windowId] in registry.becameKey(windowId) }
            ).frame(width: 0, height: 0))
            .frame(minWidth: 1180, minHeight: 720)
            .appAppearance()
            .onAppear {
                registry.requestWindow = { [openWindow] in openWindow(value: $0) }
                registry.register(windowId, server: id)
                if savedServer != id { savedServer = id }
                Self.applyLaunchArtifactOnce(store)
            }
            .onChange(of: id) { _, new in if savedServer != new { savedServer = new } }
            .onDisappear { registry.unregister(windowId) }
            // shephrd:// from outside (the herdr plugin's "Open in Shephrd", a `shephrd://pair` link).
            .onOpenURL { [registry, windowId] in registry.openExternal($0, arrivedAt: windowId) }
            // Every link inside the app: file paths, @mentions, PR links, shephrd:// routes, on this window's server.
            .environment(\.openURL, OpenURLAction { url in
                store.open(url)
                return .handled
            })
    }

    private static var launchArtifactApplied = false

    /// Screenshot helper: `--artifact <art-…>` opens that artifact's viewer once the Workspaces load (first window only).
    private static func applyLaunchArtifactOnce(_ store: AppStore) {
        guard !launchArtifactApplied else { return }
        launchArtifactApplied = true
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "--artifact"), i + 1 < args.count {
            let id = args[i + 1]
            Task { try? await Task.sleep(for: .seconds(2)); store.openArtifact(id) }
        }
    }
}

/// Settings (⌘,) on the server of the window used last: Phone access, Apps and Agent tools talk to that server.
struct SettingsRoot: View {
    @Environment(StoreRegistry.self) private var registry
    @State private var holder = UUID()

    var body: some View {
        if registry.needsOnboarding {
            // No server to show settings for (client mode with none paired, or no mode yet): only the mode, and no store,
            // so nothing reaches localhost.
            SettingsPage { MacModeSettings() }
                .frame(width: SettingsMetrics.paneWidth, height: 360, alignment: .top)
                .background(Theme.canvas)
                .appAppearance()
        } else {
            serverSettings
        }
    }

    @ViewBuilder private var serverSettings: some View {
        let id = registry.lastServer
        SettingsView()
            .id(id)
            .environment(registry.store(for: id))
            .appAppearance()
            // Settings keeps its server's store alive like a window does, without becoming a routing target.
            .onAppear { registry.register(holder, server: id) }
            .onChange(of: id) { _, new in registry.register(holder, server: new) }
            .onDisappear { registry.unregister(holder) }
    }
}
