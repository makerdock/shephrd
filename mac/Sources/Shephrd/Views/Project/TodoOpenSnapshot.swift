import AppKit
import SwiftUI

/// `--render-todo-open <dir>`: what clicking a todo in the todo list lands on, from the demo fixtures, rendered off
/// screen (`ImageRenderer`; no window, no screen capture). Each step makes the same store call the row's click makes,
/// checks where that took the app (`selectedTab`, the highlight), then draws that screen at the window's size:
/// - `todo-open-closed.png`: a closed todo (Wallet connect retry) → its transcript, read-only, Reopen in place of the composer.
/// - `todo-open-subtodo.png`: a live Session's sub-todo (Share links staging › its first running todo) → its chat with a
///   composer, the todo highlighted in its Todos.
@MainActor
enum TodoOpenSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        guard let ws = store.workspaces.first(where: { $0.id == "wA" }),
              let closed = ws.closedSessions.first(where: { $0.id == "cs_wallet" }),
              let live = ws.orchestrators.first(where: { $0.id == "wA:share" }), let plan = store.plan(for: live) else {
            fail("demo fixtures missing")
        }
        var ok = true

        // A closed todo.
        store.openClosed(closed, todo: closed.plan?.allTodos.first?.id)
        guard store.selectedTab == .closed(closed.id) else { fail("a closed todo didn't open its transcript") }
        let closedPane = AppStore.closedPane(closed.id)
        ok = write(Screen(title: closed.name, subtitle: "Closed automatically · \(closed.reason)", branch: closed.branch,
                          messages: store.messages(for: closedPane), plan: closed.plan) {
                       AnyView(ReopenBar(closed: closed))
                   }, store: store, to: url.appendingPathComponent("todo-open-closed.png")) && ok

        // A live Session's sub-todo.
        let todo = plan.allTodos.first { $0.status == .running } ?? plan.allTodos.first
        store.openSession(live.id, todo: todo?.id)
        guard store.selectedTab == .project(live.id), store.highlightedTodo[live.id] == todo?.id else { fail("a sub-todo didn't open its Session") }
        ok = write(Screen(title: plan.title, subtitle: "Working", branch: live.session?.branch ?? plan.branch,
                          messages: store.messages(for: store.chatPane(for: live)), plan: plan) {
                       AnyView(ComposerMock(placeholder: "Message the \(live.displayName) agent…", replying: nil))
                   }, store: store, to: url.appendingPathComponent("todo-open-subtodo.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func fail(_ why: String) -> Never {
        FileHandle.standardError.write(Data("render-todo-open: \(why)\n".utf8))
        exit(1)
    }

    private static func write<V: View>(_ view: V, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view.frame(width: 1208, height: 820)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 1208, height: 820)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }

    /// The Session screen as the window draws it, without its scroll views (which `ImageRenderer` can't draw): header,
    /// the newest turns at the bottom, the footer (composer or Reopen), and the Todos column.
    private struct Screen: View {
        var title: String
        var subtitle: String
        var branch: String?
        var messages: [ChatMessage]
        var plan: ProjectPlan?
        var footer: () -> AnyView

        var body: some View {
            HStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 0) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Text(title).font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
                            if let branch { BranchBadge(branch: branch, size: 11).frame(maxWidth: 220, alignment: .leading) }
                        }
                        Text(subtitle).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    }
                    .padding(.horizontal, 32).padding(.top, 18)
                    Color.clear
                        .overlay(alignment: .bottomLeading) {
                            TranscriptView(messages: Array(messages.suffix(20)), orchestrator: nil, working: false)
                                .padding(.horizontal, 32).padding(.vertical, 20)
                        }
                        .clipped()
                    footer().padding(.horizontal, 32).padding(.bottom, 18)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                Rectangle().fill(Theme.line).frame(width: 1)
                Color.clear
                    .overlay(alignment: .top) {
                        VStack(alignment: .leading, spacing: 0) {
                            if let plan { TodosSection(plan: plan) } else { NoPlanYet() }
                        }
                        .padding(.horizontal, 24).padding(.top, 24)
                    }
                    .frame(width: 380)
                    .clipped()
            }
            .background(Theme.canvas)
        }
    }
}
