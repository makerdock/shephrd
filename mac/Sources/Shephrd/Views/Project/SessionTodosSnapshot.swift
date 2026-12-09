import AppKit
import SwiftUI

/// `--render-session-todos <dir>`: a Session's right column (its own todo list over the plan) rendered off screen
/// (`ImageRenderer`; no window, no screen capture) on made-up lists: `before` (no list: the column as it was), `empty`
/// (the new empty state), `typical`, and `worst` (50 items, a long and an unbreakable title, non-Latin text, emoji,
/// declined items with long reasons). One PNG each, plus the typical list with every item done.
@MainActor
enum SessionTodosSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        let plan = DemoData.sharePlan()
        var allDone = SessionTodosFixtures.typical
        for i in allDone.indices where allDone[i].isOpen { allDone[i].status = .done; allDone[i].completedAt = allDone[i].updatedAt }
        var ok = true
        for (name, todos, empty) in [
            ("session-todos-before", [SessionTodo](), false),
            ("session-todos-empty", [SessionTodo](), true),
            ("session-todos-typical", SessionTodosFixtures.typical, true),
            ("session-todos-all-done", allDone, true),
            ("session-todos-worst", SessionTodosFixtures.worst, true),
        ] {
            ok = write(Column(todos: todos, showsEmpty: empty, plan: plan), store: store, to: url.appendingPathComponent("\(name).png")) && ok
        }
        exit(ok ? 0 : 1)
    }

    /// The detail column of `ProjectView` at the window's width, on the canvas.
    private struct Column: View {
        var todos: [SessionTodo]
        var showsEmpty: Bool
        var plan: ProjectPlan

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                SessionTodosSection(todos: todos, showsEmpty: showsEmpty)
                TodosSection(plan: plan)
            }
            .padding(.horizontal, DetailColumnMetrics.side)
            .frame(width: 380, height: 900, alignment: .topLeading)
            .clipped()
            .background(Theme.canvas)
        }
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotScheme.current))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 380, height: 900)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
