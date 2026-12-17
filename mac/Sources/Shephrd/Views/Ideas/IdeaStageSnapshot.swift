import AppKit
import SwiftUI

/// `--render-idea-stages <dir>` (Supervisor item M): an idea's stage rows in the four states that matter: not started,
/// running, done with its file, done without it, then a worst-case page (long names, a missing agent, a deleted file, an
/// unknown stage). The items are decoded from JSON, as the server sends them, so the same harness builds before and after
/// the stage fields (`startedAt`, `agent`, `output`) exist: a build without them ignores them.
extension IdeaSnapshot {
    private static func items(_ json: String) -> [IdeaItem] {
        (try? JSONDecoder().decode([IdeaItem].self, from: Data(json.utf8))) ?? []
    }

    /// Emberline, as the server sends it mid-run: Research done with its file, the PRD done but its file deleted, user
    /// flows running, three stages not started.
    private static func emberline(pane: String) -> Idea {
        var idea = IdeaFixtures.tideClock
        idea.id = "emberline"
        idea.name = "Emberline"
        idea.pitch = "A campfire timer that turns a cooking session into a story you can share."
        idea.root = NSHomeDirectory() + "/Documents/code/expeiremnts/emberline"
        idea.agentPaneId = pane
        idea.items = items("""
        [
         {"id":"research","label":"Research","status":"done","files":["research/RESEARCH.md"],"paneId":"\(pane)","startedAt":"2026-12-16T18:02:11.000Z","agent":"planning","output":"research/RESEARCH.md"},
         {"id":"prd","label":"PRD","status":"done","files":[],"paneId":"\(pane)","startedAt":"2026-12-16T18:21:40.000Z","agent":"planning","output":null},
         {"id":"flows","label":"User flows","status":"working","files":[],"paneId":"\(pane)","startedAt":"2026-12-16T18:40:03.000Z","agent":"planning","output":null,
          "detail":"The planning agent is writing docs/FLOWS.md","progress":{"done":2,"total":5,"current":"Onboarding"}},
         {"id":"screens","label":"Screens","status":"todo","files":[]},
         {"id":"landing","label":"Landing page","status":"todo","files":[]},
         {"id":"brand","label":"Brand & design system","status":"todo","files":[]}
        ]
        """)
        idea.done = 2
        return idea
    }

    /// The same page with everything wrong at once: long names in every field, an agent that is gone, a deleted file,
    /// a file with a long non-Latin name, a stage id this build doesn't know, a Codex tab that finished.
    private static func worstCase(pane: String) -> Idea {
        var idea = emberline(pane: pane)
        idea.name = "Emberline: a campfire timer for people who cook, tell stories about it and never finish either one"
        idea.items = items("""
        [
         {"id":"research","label":"Research into every competing campfire, cooking and storytelling timer on every store","status":"done",
          "files":["research/RESEARCH.md"],"paneId":"\(pane)","startedAt":"2026-12-16T18:02:11.000Z","agent":"planning","output":"research/RESEARCH.md"},
         {"id":"prd","label":"PRD","status":"done","files":["docs/PRD-ünïcödé-これは非常に長いファイル名のテスト-ملف-طويل-جدا.md"],"paneId":"wI:p77","startedAt":"2026-12-16T18:21:40.000Z","agent":"planning",
          "output":"docs/PRD-ünïcödé-これは非常に長いファイル名のテスト-ملف-طويل-جدا.md"},
         {"id":"flows","label":"User flows","status":"working","files":[],"detail":"Its agent was closed by hand; Shephrd has not noticed yet, and this line is long enough to wrap onto a second and a third line of the row.","paneId":null},
         {"id":"screens","label":"Screens","status":"done","files":["docs/SCREENS.md"],"output":null,"paneId":"wI:p78","agent":"codex","startedAt":"2026-12-16T19:05:00.000Z"},
         {"id":"landing","label":"Landing page","status":"failed","files":[],"detail":"Its agent stopped before it finished. Retry to run it again.","paneId":"\(pane)","startedAt":"2026-12-16T19:30:00.000Z","agent":"planning"},
         {"id":"something-new","label":"A stage a newer server added","status":"someday","files":[]}
        ]
        """)
        idea.done = 3
        return idea
    }

    static func renderIdeaStagesAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        IdeaFixtures.load(into: store)
        let pane = IdeaFixtures.tidePane
        let block = { (idea: Idea) in IdeaChecklist(idea: idea, open: { _, _ in }).padding(24).background(Theme.surface) }
        let normal = emberline(pane: pane)
        let worst = worstCase(pane: pane)
        var ok = write(block(normal), store: store, width: 756, height: nil, to: out, "idea-stages-states.png")
        ok = write(block(worst), store: store, width: 756, height: nil, to: out, "idea-stages-worst.png") && ok
        for (name, idea) in [("idea-stages-page.png", normal), ("idea-stages-page-worst.png", worst)] {
            store.upsertIdea(idea)
            store.openIdea(idea.id)
            let page = VStack(spacing: 0) {
                if let idea = store.selectedIdea { IdeaHeader(idea: idea); IdeaView(idea: idea) }
            }
            .background(Theme.surface)
            ok = write(page, store: store, width: 1240, height: 1100, to: out, name) && ok
        }
        exit(ok ? 0 : 1)
    }
}
