import SwiftUI

/// "Todo list 3 of 7": the Session's own living list (`todo_*` MCP tools), newest state first in the detail column.
/// Open items on top (in progress first), then declined ones with their reason, then the finished ones folded under
/// "Done N" once there is anything left to do. A subtask hangs under its parent with a rail. Read-only: the agent keeps
/// it, and the Workspace agent edits it when you ask.
struct SessionTodosSection: View {
    var todos: [SessionTodo]
    /// Show the empty state ("The agent writes its list first") for a Session with no items yet.
    var showsEmpty = true
    @State private var doneOpen: Bool?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if todos.isEmpty {
            if showsEmpty { empty }
        } else {
            list
        }
    }

    private var empty: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Todo list").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
            Text("Nothing yet. The agent writes its list as its first step, and you can ask it (or the Workspace agent) to add items.")
                .font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
        }
        .padding(.top, 4).padding(.bottom, 24)
    }

    private var list: some View {
        let groups = todos.grouped
        // An item is "finished" when it and all its subtasks are settled and it is done; declined stay in view.
        let finished = groups.filter { $0.item.status == .done && $0.subtasks.allSatisfy { !$0.isOpen } }
        let active = groups.filter { g in !finished.contains { $0.item.id == g.item.id } }
        let shownDone = doneOpen ?? (todos.openCount == 0)
        return VStack(alignment: .leading, spacing: 0) {
            header
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
            ForEach(active, id: \.item.id) { g in
                SessionTodoRow(item: g.item, subtasks: g.subtasks)
            }
            if !finished.isEmpty {
                Button {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { doneOpen = !shownDone }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: shownDone ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint).frame(width: 12)
                        Text("Done").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text)
                        Text("\(finished.count)").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                        Spacer()
                    }
                    .padding(.vertical, 10).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Done items, \(finished.count)")
                .accessibilityHint(shownDone ? "Hides them" : "Shows them")
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                if shownDone {
                    ForEach(finished, id: \.item.id) { g in SessionTodoRow(item: g.item, subtasks: g.subtasks) }
                }
            }
        }
        .padding(.bottom, 28)
    }

    private var header: some View {
        let top = todos.filter { $0.parentId == nil }
        let settled = top.filter { !$0.isOpen }.count
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Todo list").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(settled) of \(top.count)").font(Theme.font(13)).foregroundStyle(Theme.text).monospacedDigit()
                Spacer()
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Theme.ink3)
                    Capsule().fill(Theme.textStrong.opacity(0.85))
                        .frame(width: geo.size.width * CGFloat(settled) / CGFloat(max(top.count, 1)))
                }
            }
            .frame(height: 3)
            .accessibilityHidden(true)
        }
        .padding(.bottom, 14)
    }
}

/// One item and its subtasks. A declined item shows its reason under the title; a log line names who did the work.
struct SessionTodoRow: View {
    var item: SessionTodo
    var subtasks: [SessionTodo]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            line(item, indent: 0)
            if !subtasks.isEmpty {
                HStack(alignment: .top, spacing: 0) {
                    Rectangle().fill(Theme.line).frame(width: 1).padding(.leading, 7).padding(.bottom, 6)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(subtasks) { s in line(s, indent: 0, compact: true) }
                    }
                    .padding(.leading, 13)
                }
            }
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
        }
        .accessibilityElement(children: .contain)
    }

    private func line(_ t: SessionTodo, indent: CGFloat, compact: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 10) {
            SessionTodoIcon(status: t.status).frame(width: 14, height: 18)
            VStack(alignment: .leading, spacing: 3) {
                Text(t.title)
                    .font(Theme.font(compact ? 13 : 13.5, t.status == .inProgress ? .semibold : .medium))
                    .foregroundStyle(t.isOpen ? Theme.textStrong : Theme.text)
                    .strikethrough(t.status == .declined, color: Theme.textFaint)
                    .lineLimit(3).truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(t.title)
                if t.status == .declined, let why = t.declinedReason {
                    Text(why).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
                if let last = t.log.last, t.status != .declined {
                    Text(last.subtaskId.map { "\($0) · \(last.text)" } ?? last.text)
                        .font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            if t.addedBy != .agent && t.addedBy != .unknown {
                Text(t.addedBy == .user ? "You" : "Workspace")
                    .font(Theme.font(11, .medium)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Capsule().fill(Theme.ink2))
                    .fixedSize()
                    .help("Added by \(t.addedBy == .user ? "you" : "the Workspace agent")")
            }
        }
        .padding(.vertical, 9)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(t.title), \(SessionTodoIcon.words(t.status))\(t.declinedReason.map { ", reason: \($0)" } ?? "")")
    }
}

struct SessionTodoIcon: View {
    var status: SessionTodoStatus

    static func words(_ s: SessionTodoStatus) -> String {
        switch s {
        case .pending: return "pending"
        case .inProgress: return "in progress"
        case .done: return "done"
        case .declined: return "declined"
        case .unknown: return "unknown"
        }
    }

    var body: some View {
        Group {
            switch status {
            case .done:
                ZStack {
                    Circle().fill(Theme.ink5)
                    Image(systemName: "checkmark").font(.system(size: 7, weight: .heavy)).foregroundStyle(Theme.textStrong)
                }
                .frame(width: 14, height: 14)
            case .inProgress: Spinner(size: 12)
            case .declined:
                ZStack {
                    Circle().strokeBorder(Theme.textFaint, lineWidth: 1.3)
                    Image(systemName: "minus").font(.system(size: 7, weight: .heavy)).foregroundStyle(Theme.textFaint)
                }
                .frame(width: 14, height: 14)
            default: Circle().strokeBorder(Theme.text, lineWidth: 1.3).frame(width: 14, height: 14)
            }
        }
        .padding(.top, 2)
        .transition(.opacity)
        .animation(.easeOut(duration: 0.15), value: status)
    }
}
