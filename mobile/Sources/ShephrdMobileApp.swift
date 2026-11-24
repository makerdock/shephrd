import SwiftUI

@main
struct ShephrdMobileApp: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var pushDelegate
    @State private var store = MobileStore()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .onOpenURL { store.open($0) }
                .onAppear { pushDelegate.store = store }
                // Once paired (again): ask for notifications and register with APNs (Push.swift).
                .task(id: store.connection?.deviceId) { if store.connection != nil { await Push.start() } }
        }
    }
}

struct RootView: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        if store.connection == nil || store.pendingLink != nil || store.addingServer {
            PairView()
        } else {
            // Keyed on the connection: switching servers starts the home over (selection, stacks, sheets).
            ProjectsHome().id(store.serverGeneration).modifier(ArtifactViewerPresenter())
        }
    }
}

// `Palette` (the older colour names) now lives in Theme.swift, mapped onto the redesign's tokens.
