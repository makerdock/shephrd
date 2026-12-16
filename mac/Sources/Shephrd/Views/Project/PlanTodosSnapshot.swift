import AppKit
import SwiftUI

/// `--render-plan-todos <dir>`: the Todos section of a Session's detail column (`TodosSection`) rendered off screen
/// (`ImageRenderer`) on made-up plans, to check the live state and owner line (`TodoRowLine`) and the running mark:
/// - `plan-todos-stale`: a plan reported once and never again, no Workers (it used to say "Unassigned" on every row);
/// - `plan-todos-live`: the same plan with Workers on it, as the server's overlay (`store/plan-live.ts`) serves it,
///   plus a todo in review, one waiting on you, one failed and merged ones;
/// - `plan-todos-worst` and `plan-todos-worst-narrow` (300 pt): break-ui data: long and unbreakable titles, non-Latin
///   text, emoji, a 14-todo running wave with many Workers, long details and assignees, todos nobody owns.
/// Dark by default; `SHEPHRD_SNAPSHOT_SCHEME=light` for the light palette (`SnapshotScheme`).
@MainActor
enum PlanTodosSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.connection = .demo
        var ok = true
        for (name, plan, workers, width) in [
            ("plan-todos-stale", Fixtures.stale, [SpawnedAgent](), 380.0),
            ("plan-todos-live", Fixtures.live, Fixtures.liveWorkers, 380.0),
            ("plan-todos-worst", Fixtures.worst, Fixtures.worstWorkers, 380.0),
            ("plan-todos-worst-narrow", Fixtures.worst, Fixtures.worstWorkers, 300.0),
        ] {
            ok = write(Column(plan: plan, workers: workers, width: width), width: width, store: store, to: url.appendingPathComponent("\(name).png")) && ok
        }
        exit(ok ? 0 : 1)
    }

    private struct Column: View {
        var plan: ProjectPlan
        var workers: [SpawnedAgent]
        var width: CGFloat

        var body: some View {
            TodosSection(plan: plan, workers: workers)
                .padding(.horizontal, DetailColumnMetrics.side)
                .padding(.bottom, 24)
                .frame(width: width, alignment: .topLeading)
                .background(Theme.canvas)
        }
    }

    private static func write<V: View>(_ view: V, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, SnapshotScheme.current))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }

    enum Fixtures {
        static let id = "wC:t17"

        static func todo(_ id: String, _ title: String, _ status: TodoStatus = .queued, detail: String? = nil, assignee: String? = nil,
                         pane: String? = nil, pr: Int? = nil, tag: String? = nil, meta: String? = nil) -> Todo {
            Todo(id: id, title: title, detail: detail, status: status, tag: tag, assignee: assignee, paneId: pane, pr: pr, meta: meta)
        }

        static func worker(_ pane: String, todo: String?, title: String? = nil, status: AgentStatus = .working, runner: String = "local", kind: String = "claude") -> SpawnedAgent {
            SpawnedAgent(paneId: pane, workspaceId: "wC", kind: kind, harness: kind, role: "task", status: status, topic: nil,
                         runner: runner, title: title, todoId: todo)
        }

        static func plan(_ waves: [Wave]) -> ProjectPlan {
            ProjectPlan(orchestratorId: id, workspaceId: "wC", title: "PR-ready routine", status: .running, branch: "fleet/pr-ready",
                        prd: nil, prdUrl: nil, waves: waves, pullRequests: [], finalPr: nil, startedAt: nil, updatedAt: 0)
        }

        /// The screenshot's plan: reported once, every todo queued with no assignee.
        static let stale = plan([
            Wave(n: 1, summary: "CTA model + action routes", status: .queued, note: nil, todos: [
                todo("T1", "CTA model, action/prefs/refresh routes, Swift mirrors")]),
            Wave(n: 2, summary: "", status: .queued, note: "Starts when T1 merges", todos: [
                todo("T2", "Mac expandable PR rows, CTA bar, header refresh button"),
                todo("T3", "PR-ready routine: conflicts, update-branch, rerun, stale-close")]),
            Wave(n: 3, summary: "Review loop", status: .queued, note: nil, todos: [
                todo("T4", "Review triage: auto-fix or Needs-you decision")]),
        ])

        static let liveWorkers = [worker("wC:p41", todo: "T1", runner: "cloud"), worker("wC:p42", todo: "T3"), worker("wC:p43", todo: "T5", status: .blocked)]

        /// The same plan as the server's live overlay serves it once Workers are on it, plus the other states.
        static let live = plan([
            Wave(n: 1, summary: "CTA model + action routes", status: .running, note: nil, todos: [
                todo("T1", "CTA model, action/prefs/refresh routes, Swift mirrors", .running, detail: "Running tests · 14 of 22", assignee: "Claude Code · Instabox", pane: "wC:p41", meta: "12m"),
                todo("T0", "Plan and PRD", .merged, assignee: "Claude Code", pr: 520)]),
            Wave(n: 2, summary: "", status: .running, note: nil, todos: [
                todo("T2", "Mac expandable PR rows, CTA bar, header refresh button", .review, assignee: "Claude Code", pr: 524),
                todo("T3", "PR-ready routine: conflicts, update-branch, rerun, stale-close", .running, assignee: "Claude Code", pane: "wC:p42"),
                todo("T5", "Header refresh button", .blocked, detail: "Asks which refresh interval", assignee: "Claude Code", pane: "wC:p43"),
                todo("T6", "Stale PR close message", .queued)]),
            Wave(n: 3, summary: "Review loop", status: .queued, note: "Starts when wave 2 merges", todos: [
                todo("T4", "Review triage: auto-fix or Needs-you decision"),
                todo("T7", "Retry a failed auto-fix", .failed, detail: "Box ran out of disk")]),
        ])

        static let worstWorkers: [SpawnedAgent] = (1...10).map { worker("wW:p\($0)", todo: "W\($0)", runner: $0 % 3 == 0 ? "cloud" : "local", kind: $0 % 4 == 0 ? "codex" : "claude") }

        static let worst = plan([
            Wave(n: 1, summary: "A wave summary that goes on far longer than any column could hold without truncating it somewhere sensible", status: .running, note: nil, todos:
                (1...14).map { i -> Todo in
                    switch i {
                    case 1: return todo("W1", "Supercalifragilisticexpialidocious_unbreakable_identifier_with_no_spaces_at_all_anywhere", .running, detail: "A very long detail line about what the Worker is doing right now that will not fit", pane: "wW:p1")
                    case 2: return todo("W2", "共有リンクのプレビューを生成し、期限切れのリンクを無効にする", .running, assignee: "Claude Code · Instabox · a very long assignee label", pane: "wW:p2")
                    case 3: return todo("W3", "🚀 Ship it 🎉🎉🎉 with emoji in the title", .review, pane: "wW:p3", pr: 99999)
                    case 4: return todo("W4", "x", .blocked, pane: "wW:p4")
                    case 5: return todo("W5", "Nobody owns this one and it has no detail", .queued)
                    case 6: return todo("W6", "Failed with a long reason", .failed, detail: String(repeating: "error ", count: 30))
                    case 7: return todo("W7", "Has a tag and a meta and a Worker", .running, pane: "wW:p7", tag: "Very long tag label", meta: "1h 59m")
                    default: return todo("W\(i)", "Todo number \(i) in a busy wave", i.isMultiple(of: 2) ? .running : .queued, pane: i.isMultiple(of: 2) && i <= 10 ? "wW:p\(i)" : nil)
                    }
                }),
            Wave(n: 2, summary: "Revoke and expire", status: .queued, note: nil, todos: [todo("X1", "One todo nobody owns, in a queued wave")]),
        ])
    }
}
