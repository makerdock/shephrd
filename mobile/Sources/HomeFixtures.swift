import SwiftUI

#if DEBUG
/// `-homeFixture`: the real home (`ProjectsHome`: the pager and the bottom bar) on five made-up projects, each with a
/// 40-message Workspace agent chat, and no server (`loadChat` returns at once without a connection). For recordings of
/// the bar: re-tapping the current project's tile scrolls its chat to the newest message, and tapping another centres it.
///
/// `-homeFixture jump [query]` opens the Jump sheet (⌘K) over it, typed into; `-homeFixture search [query]` opens
/// "All projects" searching (⌘F). Both with a few Sessions and ideas to find.
struct HomeFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let i = args.firstIndex(of: "-homeFixture") ?? 0
        let open = args.indices.contains(i + 1) ? args[i + 1] : nil
        let query = args.indices.contains(i + 2) ? args[i + 2] : ""
        ProjectsHome(fixtureOpen: open, fixtureQuery: query)
            .onAppear {
                store.seedFixture(HomeFixtures.state, chats: HomeFixtures.chats)
                store.setFixtureIdeas(HomeFixtures.ideas)
            }
    }
}

enum HomeFixtures {
    static let names = ["orbit-web", "ledger-api", "harbor-ios", "atlas-docs", "pixel-lab"]

    static var state: FleetState {
        FleetState(herdrConnected: true, herdrVersion: nil,
                   workspaces: names.enumerated().map { i, name in
                       Workspace(id: "fx\(i)", name: name, root: nil, orchestrators: sessions(i), workspaceAgentId: nil, profile: nil)
                   },
                   updatedAt: nil)
    }

    /// Two or three open Sessions per project (one needing you), for the Jump sheet.
    static func sessions(_ project: Int) -> [Orchestrator] {
        let titles = [["fix login redirect", "build-level caching", "[blocked] review billing PR"],
                      ["rate limiter for /v2", "ledger export to CSV"],
                      ["keyboard shortcuts on iPad", "push notification sounds", "TestFlight build 31"],
                      ["API reference rewrite", "level up the quickstart"],
                      ["shader playground", "levels editor"]][project]
        return titles.enumerated().compactMap { j, title in
            let json = """
            {"id": "fx\(project)-s\(j)", "workspaceId": "fx\(project)", "name": "\(title)", "leadPaneId": "p\(j)",
             "status": "\(j == 0 ? "working" : "idle")", "needsYou": \(j == 2 || (project == 1 && j == 1)),
             "level": "project", "lastActivityAt": \(1_764_000_000_000 - Double(project * 10 + j) * 60_000)}
            """
            return try? JSONDecoder().decode(Orchestrator.self, from: Data(json.utf8))
        }
    }

    static var ideas: [Idea] {
        ["Level-based onboarding", "Shephrd for Android", "Weekly digest email"].enumerated().compactMap { i, name in
            let json = """
            {"id": "idea-\(i)", "name": "\(name)", "pitch": "", "done": 0,
             "createdAt": "2026-12-0\(i + 1)T10:00:00Z", "updatedAt": "2026-12-0\(i + 1)T10:00:00Z"}
            """
            return try? JSONDecoder().decode(Idea.self, from: Data(json.utf8))
        }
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
