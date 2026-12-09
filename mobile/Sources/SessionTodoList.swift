import SwiftUI

/// A Session's own todo list (the agent keeps it through the `todo_*` tools), as the sections of the Session page's
/// **Todos** sheet: open items first, declined ones with their reason, finished ones folded under "Done". Read-only; to
/// add an item, ask the Session or the Workspace agent in chat.
struct SessionTodoSections: View {
    let todos: [SessionTodo]
    @State private var doneOpen: Bool?

    var body: some View {
        let groups = todos.grouped
        let finished = groups.filter { $0.item.status == .done && $0.subtasks.allSatisfy { !$0.isOpen } }
        let active = groups.filter { g in !finished.contains { $0.item.id == g.item.id } }
        let top = groups.map(\.item)
        let settled = top.filter { !$0.isOpen }.count
        let showDone = doneOpen ?? (todos.openCount == 0)
        Group {
            Section {
                if todos.isEmpty {
                    Text("Nothing yet. The agent writes its list as its first step; ask it, or the Workspace agent, to add items.")
                        .font(Theme.text(.subheadline)).foregroundStyle(.secondary)
                }
                ForEach(active, id: \.item.id) { g in
                    SessionTodoRowView(item: g.item, subtasks: g.subtasks)
                }
                // An item ticked off by the agent (SSE) slides out to Done; a new one eases in.
                .animation(Motion.standard, value: active.map(\.item.id))
            } header: {
                HStack {
                    Text("Todo list")
                    Spacer()
                    if !top.isEmpty { Text("\(settled) of \(top.count)").monospacedDigit().contentTransition(.numericText()).animation(Motion.quick, value: settled) }
                }
            }
            if !finished.isEmpty {
                Section {
                    Button {
                        withAnimation(Motion.quick) { doneOpen = !showDone }
                    } label: {
                        HStack {
                            Text("Done").foregroundStyle(.primary)
                            Text("\(finished.count)").foregroundStyle(.secondary)
                            Spacer()
                            Image(systemName: "chevron.right").font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.text3)
                                .rotationEffect(.degrees(showDone ? 90 : 0))
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(showDone ? "Hides finished items" : "Shows finished items")
                    if showDone {
                        ForEach(finished, id: \.item.id) { g in SessionTodoRowView(item: g.item, subtasks: g.subtasks) }
                    }
                }
            }
        }
    }
}

private struct SessionTodoRowView: View {
    let item: SessionTodo
    let subtasks: [SessionTodo]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            line(item)
            ForEach(subtasks) { s in line(s, subtask: true).padding(.leading, 26) }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
    }

    private func line(_ t: SessionTodo, subtask: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: icon(t.status)).foregroundStyle(color(t.status)).imageScale(.medium).frame(width: 18)
            VStack(alignment: .leading, spacing: 3) {
                Text(t.title)
                    .font(Theme.text(subtask ? .footnote : .subheadline))
                    .fontWeight(t.status == .inProgress ? .semibold : .regular)
                    .foregroundStyle(t.isOpen ? Color.primary : Color.secondary)
                    .strikethrough(t.status == .declined)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
                if t.status == .declined, let why = t.declinedReason {
                    Text(why).font(Theme.text(.caption)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                } else if let last = t.log.last {
                    Text(last.subtaskId.map { "\($0) · \(last.text)" } ?? last.text)
                        .font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 4)
            if t.addedBy == .user || t.addedBy == .orchestrator {
                Text(t.addedBy == .user ? "You" : "Workspace")
                    .font(Theme.text(.caption2, .medium)).foregroundStyle(.secondary)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Capsule().fill(Color.secondary.opacity(0.15)))
                    .fixedSize()
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(t.title), \(words(t.status))\(t.declinedReason.map { ", reason: \($0)" } ?? "")")
    }

    private func words(_ s: SessionTodoStatus) -> String {
        switch s {
        case .pending: return "pending"
        case .inProgress: return "in progress"
        case .done: return "done"
        case .declined: return "declined"
        case .unknown: return "unknown"
        }
    }

    private func icon(_ s: SessionTodoStatus) -> String {
        switch s {
        case .done: return "checkmark.circle.fill"
        case .inProgress: return "circle.dotted.circle"
        case .declined: return "minus.circle"
        default: return "circle"
        }
    }

    private func color(_ s: SessionTodoStatus) -> Color {
        switch s {
        case .done: return Theme.done
        case .inProgress: return Theme.working
        default: return Theme.text3
        }
    }
}

#if DEBUG
/// `-sessionTodosFixture [none|typical|worst]`: the Session's Todos sheet on made-up lists (no server), for screenshots.
struct SessionTodosFixtureScreen: View {
    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let todos: [SessionTodo] = args.contains("worst") ? SessionTodosFixtures.worst : args.contains("none") ? [] : SessionTodosFixtures.typical
        NavigationStack {
            SessionPlanList(plan: nil, todos: todos, status: "working", branch: "feat/session-todos-mcp-299a", progress: nil)
                .navigationTitle("Todos").navigationBarTitleDisplayMode(.inline)
        }
    }
}
#endif
