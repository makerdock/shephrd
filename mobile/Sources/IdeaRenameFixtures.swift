import SwiftUI

#if DEBUG
/// `-ideaRenameFixture [list|page|sheet|suggested|fallback]`: Rename and "Suggest a name" on fixture ideas, no Mac
/// needed (screenshots). `list`: the Ideas list (long-press a row for Rename… / Suggest a name); `page`: the idea stuck
/// with its whole first sentence as its name; `sheet`: its Rename sheet as it opens; `suggested`: with an AI name;
/// `fallback`: with the description's first words, when the model couldn't answer.
struct IdeaRenameFixtureScreen: View {
    @Environment(MobileStore.self) private var store
    @State private var renaming: IdeaRenameStart?

    private var pick: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-ideaRenameFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "list"
    }

    var body: some View {
        NavigationStack {
            if pick == "list" {
                IdeasList()
            } else {
                IdeaPage(ideaId: IdeaRenameFixtures.gameId)
            }
        }
        .onAppear { store.setFixtureIdeas(IdeaRenameFixtures.ideas) }
        .task {
            guard let game = IdeaRenameFixtures.ideas.first, ["sheet", "suggested", "fallback"].contains(pick) else { return }
            try? await Task.sleep(for: .milliseconds(600))
            renaming = IdeaRenameStart(idea: game)
        }
        .sheet(item: $renaming) { start in
            switch pick {
            case "suggested": RenameIdeaSheet(idea: start.idea, name: "Tilt Maze", suggestion: IdeaNameSuggestion(name: "Tilt Maze", source: "ai"))
            case "fallback": RenameIdeaSheet(idea: start.idea, name: "Iphone game", suggestion: IdeaNameSuggestion(name: "Iphone game", source: "heuristic"))
            default: RenameIdeaSheet(idea: start.idea)
            }
        }
    }
}

enum IdeaRenameFixtures {
    static let gameId = "a-iphone-game-that-leverages-accelerometer"

    static var ideas: [Idea] {
        [
            idea(gameId, "a iphone game that leverages accelerometer to tilt a marble through a maze",
                 "Tilt the phone to roll a marble through hand-drawn mazes; every level is one screen and takes under a minute.", done: 1),
            idea("streamer-reaction-extension", "Streamer Reaction", "A Chrome extension that drops an AI streamer facecam onto any page.", done: 3),
            idea("tiny-ledger", "Tiny Ledger", "A shared budget for two, one tap per expense.", done: 0),
        ]
    }

    private static func idea(_ id: String, _ name: String, _ pitch: String, done: Int) -> Idea {
        let items = ["prd": "PRD", "flows": "User flows", "screens": "Screens", "brand": "Logo & branding"]
        let order = ["prd", "flows", "screens", "brand"]
        let itemJSON = order.enumerated().map { i, k in
            #"{"id": "\#(k)", "label": "\#(items[k]!)", "status": "\#(i < done ? "done" : "todo")", "files": []}"#
        }.joined(separator: ",")
        let json = """
        {"id": "\(id)", "name": "\(name)", "pitch": "\(pitch)", "root": "/Users/you/Documents/code/expeiremnts/\(id)",
         "items": [\(itemJSON)], "done": \(done), "agentPaneId": null, "brandChoice": null, "estimate": null, "graduatedTo": null,
         "createdAt": "2026-11-20T10:00:00.000Z", "updatedAt": "2026-11-24T09:30:00.000Z"}
        """
        return try! JSONDecoder().decode(Idea.self, from: Data(json.utf8))
    }
}
#endif
