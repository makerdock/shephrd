import SwiftUI

@main
struct ShephrdMobileApp: App {
    @UIApplicationDelegateAdaptor(PushDelegate.self) private var pushDelegate
    @State private var store = MobileStore.shared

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
                // Siri's "Call Shephrd about ‹Workspace›" learns the Workspace names (CallIntents.swift).
                .onChange(of: store.workspaces.map(\.id)) { ShephrdShortcuts.updateAppShortcutParameters() }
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
        } else if ProcessInfo.processInfo.arguments.contains("-callFixture") {
            // `-callFixture`: the call screen on a scripted demo call (no key, no Mac); `-callFixture noKey` the no-key screen.
            CallFixtureScreen()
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
            ProjectsHome().id(store.serverGeneration).modifier(ArtifactViewerPresenter()).modifier(CallPresenter())
        }
    }
}

#if DEBUG
/// The three wordy fixture cards (`CardFixtures`, shared with the Mac), one per page, in the real deck.
/// `-cardFixtures` alone shows the ops card; `-cardFixture pr` / `decision` picks another; `-cardRaw` leaves out the
/// server's short text. Live PR status: `pr-merged` (merged elsewhere: ✓ Merged + Dismiss) and `pr-conflicts` (a Merge
/// the server refused: the plain line, then Fix conflicts).
struct CardFixturesScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        // With the server's short text (headline, check), unless `-cardRaw`: the cards as an older server sent them.
        let items = CardFixtures.items(shortText: !args.contains("-cardRaw"))
        let pick = args.firstIndex(of: "-cardFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "ops"
        let index = ["ops": 0, "pr": 1, "pr-merged": 1, "pr-conflicts": 1, "decision": 2][pick] ?? 0
        var item = items[index]
        if pick == "pr-merged" {
            item.pr?.state = "merged"
            item.mergeBlocker = "merged"
            item.actions = ["open", "dismiss"]
        } else if pick == "pr-conflicts" {
            item.pr?.mergeable = false
            item.pr?.mergeState = "DIRTY"
            item.mergeBlocker = "conflicts"
            item.actions = ["open", "dismiss"]
            if item.orchestratorId == nil { item.closedId = "cs_fixture" }
        }
        return ScrollView {
            NeedsYouDeck(items: [item]).padding(16)
        }
        .background(Theme.bg)
        .onAppear {
            if pick == "pr-conflicts", let url = item.pr?.url {
                store.showMergeFailure(CardMergeFailure(message: "Can't merge: it conflicts with main.", detail: "X Pull request is not mergeable: the merge commit cannot be cleanly created."), for: url)
            }
        }
    }
}
#endif

// `Palette` (the older colour names) now lives in Theme.swift, mapped onto the redesign's tokens.
