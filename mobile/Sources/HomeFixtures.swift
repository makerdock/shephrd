import SwiftUI

#if DEBUG
/// `-homeFixture`: the real home (`ProjectsHome`: the pager and the bottom bar) on five made-up projects, each with a
/// 40-message Workspace agent chat, and no server (`loadChat` returns at once without a connection). For recordings of
/// the bar: re-tapping the current project's tile scrolls its chat to the newest message, and tapping another centres it.
struct HomeFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        ProjectsHome()
            .onAppear { store.seedFixture(HomeFixtures.state, chats: HomeFixtures.chats) }
    }
}

enum HomeFixtures {
    static let names = ["orbit-web", "ledger-api", "harbor-ios", "atlas-docs", "pixel-lab"]

    static var state: FleetState {
        FleetState(herdrConnected: true, herdrVersion: nil,
                   workspaces: names.enumerated().map { i, name in
                       Workspace(id: "fx\(i)", name: name, root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
                   },
                   updatedAt: nil)
    }

    static var chats: [String: [ChatMessage]] {
        Dictionary(uniqueKeysWithValues: names.indices.map { i in ("fx\(i)", chat(i)) })
    }

    /// Alternating asks and replies, numbered so a recording shows where the transcript is.
    private static func chat(_ project: Int) -> [ChatMessage] {
        let start = 1_764_000_000.0
        return (1...40).map { n in
            let user = n.isMultiple(of: 2)
            let text = user
                ? "Message \(n): can you check the build for \(names[project]) and tell me what failed?"
                : "Message \(n): the build for \(names[project]) is green. I looked at the last three runs, read the logs, and nothing new is failing; the flaky test is still quarantined."
            return ChatMessage(id: "fx\(project)-\(n)", role: user ? .user : .assistant, text: text, ts: start + Double(n) * 60)
        }
    }
}
#endif
