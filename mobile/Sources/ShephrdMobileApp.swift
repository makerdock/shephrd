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
        #if DEBUG
        // `-cardFixtures`: the Needs-you deck on `CardFixtures` (no server), for before/after screenshots of the cards.
        if ProcessInfo.processInfo.arguments.contains("-cardFixtures") {
            CardFixturesScreen()
        } else {
            home
        }
        #else
        home
        #endif
    }

    @ViewBuilder private var home: some View {
        if store.connection == nil || store.pendingLink != nil || store.addingServer {
            PairView()
        } else {
            // Keyed on the connection: switching servers starts the home over (selection, stacks, sheets).
            ProjectsHome().id(store.serverGeneration).modifier(ArtifactViewerPresenter())
        }
    }
}

#if DEBUG
/// The three wordy fixture cards (`CardFixtures`, shared with the Mac), one per page, in the real deck.
/// `-cardFixtures` alone shows the ops card; `-cardFixture pr` / `decision` picks another; `-cardRaw` leaves out the
/// server's short text.
struct CardFixturesScreen: View {
    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        // With the server's short text (headline, check), unless `-cardRaw`: the cards as an older server sent them.
        let items = CardFixtures.items(shortText: !args.contains("-cardRaw"))
        let pick = args.firstIndex(of: "-cardFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "ops"
        let index = ["ops": 0, "pr": 1, "decision": 2][pick] ?? 0
        ScrollView {
            NeedsYouDeck(items: [items[index]]).padding(16)
        }
        .background(Theme.bg)
    }
}
#endif

// `Palette` (the older colour names) now lives in Theme.swift, mapped onto the redesign's tokens.
