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
        if HomeFixtures.toolImage && store.state == nil {
            // Seeded before the home is built, so it restores `-selectedWorkspace fx0` (as ChatStreamFixture does).
            Color.clear.onAppear {
                ChatMediaCache.shared.seed(HomeFixtures.mockScreen(), for: ChatMedia(src: HomeFixtures.toolImageURL, alt: "", kind: .image))
                store.seedFixture(HomeFixtures.state, chats: HomeFixtures.chats)
                store.setFixtureIdeas(HomeFixtures.ideas)
                if ProcessInfo.processInfo.arguments.contains("-withPrs") {
                    for n in HomeFixtures.names.indices { store.workspacePrs["fx\(n)"] = PullRequestsFixtureScreen.prs("mixed") }
                }
            }
        } else {
            ProjectsHome(fixtureOpen: HomeFixtures.toolImage ? nil : open, fixtureQuery: query)
                .onAppear {
                    guard !HomeFixtures.toolImage else { return }
                    store.seedFixture(HomeFixtures.state, chats: HomeFixtures.chats)
                    // `-withPrs`: the Todo page's Pull requests list on made-up PRs (`-projectMode.fx0 todo` opens that page); without it the page as it was.
                    if ProcessInfo.processInfo.arguments.contains("-withPrs") {
                        for n in HomeFixtures.names.indices { store.workspacePrs["fx\(n)"] = PullRequestsFixtureScreen.prs("mixed") }
                    }
                    store.setFixtureIdeas(HomeFixtures.ideas)
                }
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
        var all = Dictionary(uniqueKeysWithValues: names.indices.map { i in ("fx\(i)", chat(i)) })
        if toolImage { all["fx0"]! += toolTurn }
        return all
    }

    /// `-homeFixture -toolImage -selectedWorkspace fx0`: orbit-web's chat ends on a tool turn that read a .png, drawn
    /// inline under the reply's viewer (`ChatMessage.showsOnPhone`); the image is primed in the cache (no server).
    static let toolImage = ProcessInfo.processInfo.arguments.contains("-toolImage")
    static let toolImageURL = "/api/media?path=%2Ftmp%2Fclaude-0%2Fshots%2Foverview-phone.png"

    private static var toolTurn: [ChatMessage] {
        let t = 1_764_000_000.0 + 41 * 60
        let read = ToolCall(name: "Read", hint: "overview-phone.png", id: "t1", state: .ok,
                            detail: .read(file: "/tmp/claude-0/shots/overview-phone.png", line: nil),
                            images: [ToolImage(url: toolImageURL, width: 1179, height: 2556)])
        return [
            ChatMessage(id: "fx0-41", role: .user, text: "Does the iPhone screenshot match the new header?", ts: t),
            ChatMessage(id: "fx0-42", role: .tool, text: "", ts: t + 20, tools: [read]),
            ChatMessage(id: "fx0-43", role: .assistant, text: "Yes: the header in the screenshot is the new one, with the project count under the title.", ts: t + 40),
        ]
    }

    /// A made-up app screen for the tool image: a header bar and a column of cards.
    static func mockScreen() -> UIImage {
        let size = CGSize(width: 393, height: 852)
        return UIGraphicsImageRenderer(size: size).image { ctx in
            UIColor(hue: 0.62, saturation: 0.25, brightness: 0.12, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            UIColor(hue: 0.62, saturation: 0.3, brightness: 0.24, alpha: 1).setFill()
            UIBezierPath(roundedRect: CGRect(x: 16, y: 60, width: 361, height: 56), cornerRadius: 12).fill()
            ("Overview · 5 projects" as NSString).draw(at: CGPoint(x: 32, y: 76), withAttributes: [
                .font: UIFont.systemFont(ofSize: 20, weight: .semibold), .foregroundColor: UIColor.white])
            for i in 0..<5 {
                let y = 136 + CGFloat(i) * 136
                UIColor(hue: 0.62, saturation: 0.25, brightness: 0.2, alpha: 1).setFill()
                UIBezierPath(roundedRect: CGRect(x: 16, y: y, width: 361, height: 120), cornerRadius: 14).fill()
                UIColor(hue: 0.62 + CGFloat(i) * 0.04, saturation: 0.55, brightness: 0.6, alpha: 1).setFill()
                UIBezierPath(roundedRect: CGRect(x: 32, y: y + 16, width: 180, height: 14), cornerRadius: 5).fill()
                UIColor(hue: 0.62 + CGFloat(i) * 0.04, saturation: 0.55, brightness: 0.6, alpha: 0.35).setFill()
                UIBezierPath(roundedRect: CGRect(x: 32, y: y + 44, width: 329, height: 60), cornerRadius: 8).fill()
            }
        }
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
