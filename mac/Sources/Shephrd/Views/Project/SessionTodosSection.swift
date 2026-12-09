import SwiftUI

/// "Todo list 3 of 7": the Session's own living list (`todo_*` MCP tools), newest state first in the detail column.
/// Open items on top (in progress first), then declined ones with their reason, then the finished ones folded under
/// "Done N" once there is anything left to do. A subtask hangs under its parent with a rail. Read-only: the agent keeps
/// it, and the Workspace agent edits it when you ask.
/// Aqua redesign (the mock's `.det`, `.todo`, `.ck`): a bold head with an ink rule and "3 of 7" at the right, a thin
/// ink bar for the whole list, hairline rows with round checks (`RoundCheck`). An item changing state, a row arriving
/// or leaving and "Done N" opening all move with `Motion.standard`.
struct SessionTodosSection: View {
    var todos: [SessionTodo]
    /// Show the empty state ("The agent writes its list first") for a Session with no items yet.
    var showsEmpty = true
    @State private var doneOpen: Bool?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if todos.isEmpty {
                if showsEmpty { empty.motionTransition(.opacity) }
            } else {
                list.motionTransition(.opacity)
            }
        }
        // Loading → loaded, and every change of the list (a check, a new item, one declined).
        .motion(Motion.standard, value: todos)
    }

    private var empty: some View {
        VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Todo list")
            Text("Nothing yet. The agent writes its list as its first step, and you can ask it (or the Workspace agent) to add items.")
                .font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                .padding(.vertical, 12)
        }
        .padding(.top, DetailColumnMetrics.sectionGap)
    }

    private var list: some View {
        let groups = todos.grouped
        // An item is "finished" when it and all its subtasks are settled and it is done; declined stay in view.
        let finished = groups.filter { $0.item.status == .done && $0.subtasks.allSatisfy { !$0.isOpen } }
        let active = groups.filter { g in !finished.contains { $0.item.id == g.item.id } }
        let shownDone = doneOpen ?? (todos.openCount == 0)
        return VStack(alignment: .leading, spacing: 0) {
            header
            ForEach(active, id: \.item.id) { g in
                SessionTodoRow(item: g.item, subtasks: g.subtasks)
                    .motionTransition(Motion.item)
            }
            if !finished.isEmpty {
                Button {
                    withAnimation(reduceMotion ? Motion.reduced : Motion.standard) { doneOpen = !shownDone }
                } label: {
                    HStack(spacing: 8) {
                        Text("Done")
                        Text("\(finished.count)").fontWeight(.regular).monospacedDigit().contentTransition(.numericText())
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 8, weight: .semibold))
                            .rotationEffect(.degrees(shownDone ? 90 : 0))
                    }
                    .font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
                    .padding(.top, 12).padding(.bottom, 6).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Done items, \(finished.count)")
                .accessibilityHint(shownDone ? "Hides them" : "Shows them")
                .motionTransition(Motion.item)
                if shownDone {
                    ForEach(finished, id: \.item.id) { g in
                        SessionTodoRow(item: g.item, subtasks: g.subtasks)
                            .motionTransition(Motion.item)
                    }
                } else {
                    Hairline()
                }
            }
        }
        .padding(.top, DetailColumnMetrics.sectionGap)
    }

    private var header: some View {
        let top = todos.filter { $0.parentId == nil }
        let settled = top.filter { !$0.isOpen }.count
        return VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Todo list", note: "\(settled) of \(top.count)")
            // The whole list as one thin bar, right under the head's rule: it fills as items settle.
            InkProgress(value: Double(settled) / Double(max(top.count, 1)), height: 3)
                .padding(.top, 6)
        }
        .padding(.bottom, 2)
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
                    Rectangle().fill(Theme.line).frame(width: 1).padding(.leading, 7.5).padding(.bottom, 6)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(subtasks) { s in line(s, indent: 0, compact: true).motionTransition(Motion.item) }
                    }
                    .padding(.leading, 12.5)
                }
            }
            Hairline()
        }
        .accessibilityElement(children: .contain)
        .motion(Motion.standard, value: subtasks)
    }

    private func line(_ t: SessionTodo, indent: CGFloat, compact: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 10) {
            SessionTodoIcon(status: t.status)
            VStack(alignment: .leading, spacing: 2) {
                Text(t.title)
                    .font(Theme.font(compact ? 12.5 : 13, t.status == .inProgress ? .semibold : .medium))
                    .foregroundStyle(t.isOpen ? Theme.textStrong : Theme.text)
                    // Done is struck through too, like the mock's `.todo li.done b`.
                    .strikethrough(t.status == .declined || t.status == .done, color: Theme.text)
                    .lineLimit(3).truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(t.title)
                if t.status == .declined, let why = t.declinedReason {
                    Text(why).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
                if let last = t.log.last, t.status != .declined {
                    Text(last.subtaskId.map { "\($0) · \(last.text)" } ?? last.text)
                        .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            if t.addedBy != .agent && t.addedBy != .unknown {
                PageTag(text: t.addedBy == .user ? "You" : "Workspace")
                    .help("Added by \(t.addedBy == .user ? "you" : "the Workspace agent")")
            }
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(t.title), \(SessionTodoIcon.words(t.status))\(t.declinedReason.map { ", reason: \($0)" } ?? "")")
        .motion(Motion.standard, value: t.status)
    }
}

/// A Session todo's status as a round check (`RoundCheck`): done is the ink check, in progress the dashed ring,
/// declined a ring with a dash, pending an empty ring.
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

    static func mark(_ s: SessionTodoStatus) -> RoundCheck.Mark {
        switch s {
        case .done: return .done
        case .inProgress: return .running
        case .declined: return .declined
        default: return .open
        }
    }

    var body: some View {
        // The cross-fade between states is `RoundCheck`'s own (`Motion.standard`); it replaced the 0.15 s ease-out here.
        RoundCheck(mark: Self.mark(status))
            .padding(.top, 1)
    }
}
