import SwiftUI

/// The Workspace's combined todo list (`GET /api/workspaces/:id/todos`): the open Needs-you cards as rows on top, then
/// every live Session's open todos grouped under its name, each group with its PR chips and a "Done (N)" fold. Tapping a
/// todo opens its Session; tapping a Needs-you row opens the same cards as the header's sheet (`showInbox`), so
/// answering a card anywhere clears its row here. Read-only.
struct WorkspaceTodoList: View {
    let todos: WorkspaceTodos
    var showInbox: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !todos.needsYou.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(todos.needsYou.enumerated()), id: \.element.id) { i, n in
                        if i > 0 { Divider().overlay(Theme.line).padding(.leading, 36) }
                        NeedsTodoRow(needs: n, action: showInbox)
                    }
                }
                .card(radius: Theme.Radius.card)
                .motionTransition(Motion.item)
            }
            ForEach(todos.sessions) { g in
                TodoGroupCard(group: g).motionTransition(Motion.item)
            }
            if todos.needsYou.isEmpty && todos.sessions.isEmpty {
                Text("No open todos. Sessions write theirs as their first step.")
                    .font(.callout).foregroundStyle(Theme.text2).padding(.top, 8)
            }
        }
        .motion(value: todos.needsYou.map(\.id))
        .motion(value: todos.sessions.map { $0.id + ":" + $0.items.map(\.id).joined(separator: ",") })
    }
}

/// "Needs you · Merge #438": the card as a todo row.
private struct NeedsTodoRow: View {
    let needs: WorkspaceTodoNeeds
    let action: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Button(action: action) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Image(systemName: "circle.fill").font(.system(size: 9)).foregroundStyle(Theme.needs).frame(width: 18)
                    (Text("Needs you · ").foregroundStyle(Theme.needsText).fontWeight(.semibold) + Text(needs.title).foregroundStyle(Theme.text))
                        .font(.subheadline).lineLimit(3).multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 10).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(PressFadeButtonStyle())
            if let pr = needs.pr { TodoPrChip(pr: pr) }
        }
        .padding(.horizontal, 14)
        .accessibilityHint("Shows the card")
    }
}

private struct TodoGroupCard: View {
    let group: WorkspaceTodoGroup
    @State private var doneOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                NavigationLink(value: ProjectRoute.session(group.orchestratorId)) {
                    Text(group.name).font(.subheadline.weight(.bold)).foregroundStyle(Theme.text)
                        .lineLimit(2).multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(.isHeader)
                PrChips(prs: group.prs)
            }
            .padding(.horizontal, 14)
            ForEach(group.items) { t in
                Divider().overlay(Theme.line).padding(.leading, 36)
                TodoItemRow(item: t, sessionId: group.orchestratorId)
            }
            if !group.done.isEmpty {
                Divider().overlay(Theme.line).padding(.leading, 14)
                Button {
                    withAnimation(Motion.quick) { doneOpen.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Text("Done (\(group.done.count))").font(.footnote.weight(.medium)).foregroundStyle(Theme.text2)
                        Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text3)
                            .rotationEffect(.degrees(doneOpen ? 90 : 0))
                        Spacer()
                    }
                    .padding(.horizontal, 14).frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(doneOpen ? "Hides finished items" : "Shows finished items")
                if doneOpen {
                    ForEach(group.done) { t in
                        Divider().overlay(Theme.line).padding(.leading, 36)
                        TodoItemRow(item: t, sessionId: group.orchestratorId)
                    }
                }
            }
        }
        .card(radius: Theme.Radius.card)
    }
}

private struct TodoItemRow: View {
    let item: WorkspaceTodoItem
    let sessionId: String

    var body: some View {
        let done = item.status == "done"
        HStack(spacing: 8) {
            NavigationLink(value: ProjectRoute.session(sessionId)) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Image(systemName: done ? "checkmark.circle.fill" : item.status == "in_progress" ? "circle.dotted.circle" : "circle")
                        .foregroundStyle(done ? Theme.done : item.status == "in_progress" ? Theme.working : Theme.text3)
                        .frame(width: 18)
                    Text(item.title).font(.subheadline)
                        .fontWeight(item.status == "in_progress" ? .semibold : .regular)
                        .foregroundStyle(done ? Theme.text2 : Theme.text)
                        .lineLimit(4).multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 10).padding(.leading, item.parentId == nil ? 14 : 32).frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let pr = item.pr { TodoPrChip(pr: pr) }
        }
        .padding(.trailing, 14)
        .accessibilityElement(children: .contain)
    }
}

/// A Session's PRs as chips: the first two, then "+N".
private struct PrChips: View {
    let prs: [TodoPr]

    var body: some View {
        HStack(spacing: 4) {
            ForEach(prs.prefix(2), id: \.url) { TodoPrChip(pr: $0) }
            if prs.count > 2 {
                Text("+\(prs.count - 2)").font(.caption.weight(.semibold)).foregroundStyle(Theme.text3)
                    .accessibilityLabel("\(prs.count - 2) more pull requests")
            }
        }
        .fixedSize()
    }
}

/// `#123` as a pill in its state's colour and icon (open, draft, merged, closed; an open one whose checks fail goes red).
/// Tapping opens the PR on GitHub. The tap area is 44 pt tall around the 22 pt pill.
struct TodoPrChip: View {
    let pr: TodoPr

    var body: some View {
        let (color, icon, words) = Self.look(pr)
        if let url = URL(string: pr.url) {
            Link(destination: url) {
                Pill(text: "#\(pr.number)", color: color, systemImage: icon)
                    .padding(.vertical, 11).contentShape(Rectangle())
            }
            .buttonStyle(PressFadeButtonStyle())
            .accessibilityLabel("Pull request \(pr.number), \(words)")
            .accessibilityHint("Opens it on GitHub")
        }
    }

    static func look(_ pr: TodoPr) -> (Color, String, String) {
        switch pr.state {
        case "merged": return (Theme.review, "arrow.triangle.merge", "merged")
        case "closed": return (.red, "xmark.circle", "closed")
        case "draft": return (.secondary, "pencil.circle", "draft")
        default:
            switch pr.checks {
            case "failing": return (.red, "xmark.circle.fill", "open, checks failing")
            case "pending": return (Theme.working, "clock", "open, checks running")
            default: return (Theme.working, "arrow.triangle.pull", "open")
            }
        }
    }
}

#if DEBUG
/// `-workspaceTodoFixture [none|typical|worst]`: the combined list on made-up data (no server), for screenshots.
struct WorkspaceTodoFixtureScreen: View {
    static func make(_ kind: String) -> WorkspaceTodos {
        func pr(_ n: Int, _ s: String, _ c: String? = nil) -> TodoPr { TodoPr(number: n, url: "https://github.com/o/r/pull/\(n)", state: s, checks: c) }
        func item(_ i: String, _ t: String, _ s: String = "pending", pr: TodoPr? = nil, parent: String? = nil) -> WorkspaceTodoItem {
            WorkspaceTodoItem(id: i, title: t, status: s, parentId: parent, pr: pr)
        }
        if kind == "none" { return WorkspaceTodos(workspaceId: "fx", needsYou: [], sessions: []) }
        if kind == "worst" {
            let long = "Reconcile the extraordinarily long-named migration of internationalised 日本語のテキスト and emoji 🚀🚀 handling across every single surface before merging"
            let sessions = (0..<9).map { n in
                WorkspaceTodoGroup(
                    orchestratorId: "t\(n)", name: n == 0 ? long : "Session \(n)",
                    items: (0..<9).map { item("s\($0)", $0 == 0 ? long : "Item \($0) of session \(n)", $0 == 1 ? "in_progress" : "pending", pr: $0 == 2 ? pr(100 + n, "open", "failing") : nil) },
                    done: (0..<3).map { item("d\($0)", "Done \($0)", "done") },
                    prs: (0..<4).map { pr(200 + n * 4 + $0, ["open", "draft", "merged", "closed"][$0], $0 == 0 ? "pending" : nil) })
            }
            let needs = (0..<4).map { WorkspaceTodoNeeds(id: "n\($0)", kind: "pr", title: $0 == 0 ? long : "Merge #\(438 + $0)", at: Double($0), orchestratorId: nil, pr: pr(438 + $0, "open", "passing")) }
            return WorkspaceTodos(workspaceId: "fx", needsYou: needs, sessions: sessions)
        }
        return WorkspaceTodos(workspaceId: "fx", needsYou: [WorkspaceTodoNeeds(id: "n1", kind: "pr", title: "Merge #438", at: 1, orchestratorId: "t1", pr: pr(438, "open", "passing"))], sessions: [
            WorkspaceTodoGroup(orchestratorId: "t1", name: "Workspace todo: all Sessions", items: [item("s1", "Server route", "in_progress"), item("s2", "iPhone list", pr: pr(438, "open", "failing")), item("s3", "Docs")], done: [item("s4", "Explore", "done")], prs: [pr(438, "open", "failing")]),
            WorkspaceTodoGroup(orchestratorId: "t2", name: "Fix composer newline", items: [item("s1", "Verify on device")], done: [], prs: [pr(434, "merged"), pr(436, "draft")]),
        ])
    }

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let kind = args.contains("worst") ? "worst" : args.contains("none") ? "none" : "typical"
        NavigationStack {
            ScrollView { WorkspaceTodoList(todos: Self.make(kind)).padding(.horizontal, Theme.Space.margin) }
                .background(Theme.bg)
                .navigationDestination(for: ProjectRoute.self) { _ in EmptyView() }
        }
    }
}
#endif
