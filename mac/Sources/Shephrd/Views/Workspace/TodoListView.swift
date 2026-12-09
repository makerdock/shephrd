import SwiftUI

// The Workspace's Projects and Sessions as one nested todo list (the right column of the Workspace agent tab).
//
// - Each Project/Session is a todo: open, in progress (spinner or blue ring), waiting on you (amber) or done (checked).
// - Rows expand (chevron, remembered) to show their plan as sub-todos (todos grouped by wave), and under a todo its
//   live Worker; Workers no todo names come last. The parent's "3/5" is built from those children (server `progress`).
// - Done items show when they finished ("done 2:14 PM", "done yesterday", a date; exact time on hover) and stay in the
//   list, checked, until you archive them (hover button, context menu, or "Archive all done"). Order: open items
//   first in their usual order, then done ones, most recently done first.
// - Closed tabs (closed by you, the Workspace agent, or automatically once delivered) are list items too: closing
//   counts as done, and a closed one can be reopened. Archived items sit in "Archived" below and can be restored.
// Server side: `server/src/store/list-items.ts`; routes in docs/API.md ("The todo list").

/// One item of the list: a live Project (tab) or a closed one.
enum ListEntry: Identifiable {
    case live(Orchestrator)
    case closed(ClosedSession)

    /// The tab id the server keys the item by (archive/unarchive).
    var itemId: String {
        switch self {
        case .live(let o): return o.id
        case .closed(let c): return c.orchestratorId
        }
    }

    var id: String {
        switch self {
        case .live(let o): return o.id
        case .closed(let c): return c.id
        }
    }

    var completedAt: Double? {
        switch self {
        case .live(let o): return o.completedAt
        case .closed(let c): return c.completedAt ?? c.closedAt
        }
    }

    var archivedAt: Double? {
        switch self {
        case .live(let o): return o.archivedAt
        case .closed(let c): return c.archivedAt
        }
    }

    var branch: String? {
        switch self {
        case .live(let o): return o.session?.branch
        case .closed(let c): return c.branch
        }
    }

    var isDone: Bool { completedAt != nil }
}

/// The check mark of a todo or sub-todo.
enum TodoState {
    case open, working, inProgress, waiting, done, failed

    static func of(_ o: Orchestrator, plan: ProjectPlan?) -> TodoState {
        let mark = ProjectMark.of(o, plan: plan)
        switch mark {
        case .running: return .working
        case .needsYou, .review: return .waiting
        default: break
        }
        if o.completedAt != nil { return .done }
        return mark == .handedOff ? .inProgress : .open
    }

    static func of(_ t: Todo) -> TodoState {
        switch t.status {
        case .merged: return .done
        case .running: return .working
        case .review: return .inProgress
        case .blocked: return .waiting
        case .failed: return .failed
        case .queued, .unknown: return .open
        }
    }

    static func of(_ w: SpawnedAgent) -> TodoState {
        switch w.status {
        case .working: return .working
        case .blocked: return .waiting
        case .done: return .done
        default: return .open
        }
    }
}

/// A round checkbox: empty, spinning, blue ring, amber, checked, or failed.
struct TodoCheck: View {
    var state: TodoState
    var size: CGFloat = 14

    var body: some View {
        Group {
            switch state {
            case .open:
                Circle().strokeBorder(Theme.textFaint, lineWidth: 1.25)
            case .working:
                Spinner(size: size)
            case .inProgress:
                ZStack {
                    // Aqua: in progress is ink; aqua is kept for "waiting on you" below.
                    Circle().strokeBorder(Theme.textStrong, lineWidth: 1.25)
                    Circle().fill(Theme.textStrong).padding(size * 0.3)
                }
            case .waiting:
                ZStack {
                    // Aqua: an item that waits on you carries the one colour.
                    Circle().strokeBorder(Theme.accent, lineWidth: 1.25)
                    Circle().fill(Theme.field).padding(size * 0.3)
                }
            case .done:
                ZStack {
                    Circle().fill(Theme.ok.opacity(0.22))
                    Image(systemName: "checkmark").font(.system(size: size * 0.55, weight: .bold)).foregroundStyle(Theme.ok)
                }
            case .failed:
                ZStack {
                    Circle().strokeBorder(Theme.destructive, lineWidth: 1.25)
                    Image(systemName: "xmark").font(.system(size: size * 0.45, weight: .bold)).foregroundStyle(Theme.destructive)
                }
            }
        }
        .frame(width: size, height: size)
    }
}

extension Fmt {
    /// "2:14 PM" today, "yesterday", "Nov 3" this year, else "Nov 3, 2025".
    static func doneWhen(_ ms: Double, now: Date = Date()) -> String {
        let d = Date(timeIntervalSince1970: ms / 1000)
        let cal = Calendar.current
        if cal.isDate(d, inSameDayAs: now) { return d.formatted(date: .omitted, time: .shortened) }
        if cal.isDateInYesterday(d) { return "yesterday" }
        if cal.component(.year, from: d) == cal.component(.year, from: now) { return d.formatted(.dateTime.month(.abbreviated).day()) }
        return d.formatted(.dateTime.month(.abbreviated).day().year())
    }

    /// The exact time, for tooltips: "Monday, November 23, 2026 at 2:14:05 PM".
    static func exact(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(date: .complete, time: .standard)
    }
}

/// "done 2:14 PM", with the exact time on hover.
struct DoneStamp: View {
    var label = "done"
    var at: Double
    var size: CGFloat = 12

    var body: some View {
        Text("\(label) \(Fmt.doneWhen(at))")
            .font(Theme.font(size)).foregroundStyle(Theme.textFaint).lineLimit(1)
            .help("\(label.capitalized) \(Fmt.exact(at))")
    }
}

extension APIClient {
    /// Move a Project/Session (by tab id) to Archived; `unarchiveItem` restores it.
    func archiveItem(_ orchestratorId: String) async throws {
        try await raw("POST", "projects/\(orchestratorId)/archive")
    }

    func unarchiveItem(_ orchestratorId: String) async throws {
        try await raw("POST", "projects/\(orchestratorId)/unarchive")
    }

    /// Archive every done item of a Workspace.
    func archiveAllDone(_ workspaceId: String) async throws {
        try await raw("POST", "workspaces/\(workspaceId)/archive-done")
    }
}

/// Expanded rows, remembered across launches.
struct ExpandedSet {
    var raw: Binding<String>
    func contains(_ id: String) -> Bool { raw.wrappedValue.split(separator: "\n").contains { $0 == id } }
    func toggle(_ id: String) {
        var ids = raw.wrappedValue.split(separator: "\n").map(String.init)
        if let i = ids.firstIndex(of: id) { ids.remove(at: i) } else { ids.append(id) }
        raw.wrappedValue = ids.suffix(200).joined(separator: "\n")
    }
}

/// "Projects N" (open, then done) and "Archived N" below it.
struct TodoList: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @Binding var collapsed: Bool
    /// Snapshots: expand every row and the Archived section.
    var expandAll = false
    @AppStorage("todoListExpanded") private var expandedRaw = ""
    @AppStorage("archivedExpanded") private var archivedExpanded = false
    @State private var error: String?

    private var entries: [ListEntry] {
        store.projects(in: workspace).filter { !$0.isWorkspaceAgent }.map(ListEntry.live) + workspace.closedSessions.map(ListEntry.closed)
    }

    var body: some View {
        let _ = RenderProbe.hit("todoList")
        let all = entries
        let active = all.filter { $0.archivedAt == nil }
        let open = active.filter { !$0.isDone }
        let done = active.filter(\.isDone).sorted { ($0.completedAt ?? 0) > ($1.completedAt ?? 0) }
        let archived = all.filter { $0.archivedAt != nil }.sorted { ($0.archivedAt ?? 0) > ($1.archivedAt ?? 0) }
        let expanded = ExpandedSet(raw: $expandedRaw)
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Button { withAnimation(Motion.standard) { collapsed.toggle() } } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: collapsed ? "chevron.right" : "chevron.down").font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(Theme.textFaint).frame(width: 10)
                            Text("Projects").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong).fixedSize()
                            Text("\(open.count + done.count)").font(Theme.font(13)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    if !done.isEmpty {
                        Button { act { try await store.api.archiveAllDone(workspace.id) } } label: {
                            Label("Archive \(done.count) done", systemImage: "archivebox").font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                        .buttonStyle(.plain)
                        .help("Move every checked item to Archived")
                    } else {
                        Text("Each has its own agent").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    }
                }
                .padding(.bottom, 12)
                if !collapsed {
                    Rectangle().fill(Theme.line).frame(height: 1)
                    ForEach(open + done) { e in
                        ListItemRow(entry: e, expanded: expandAll || expanded.contains(e.id), toggle: { expanded.toggle(e.id) }, act: act)
                        Rectangle().fill(Theme.line).frame(height: 1)
                    }
                    if open.isEmpty && done.isEmpty {
                        Text(archived.isEmpty ? "No sessions yet. Ask the Workspace agent for something and it starts one." : "Nothing open. Archived items are below.")
                            .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 16)
                    }
                }
                if let error {
                    Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive).padding(.top, 8)
                }
            }

            if !archived.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    Button { withAnimation(Motion.standard) { archivedExpanded.toggle() } } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: (expandAll || archivedExpanded) ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(Theme.textFaint).frame(width: 10)
                            Text("Archived").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                            Text("\(archived.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                            Spacer()
                            Text("Restore any").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, 12)
                    if expandAll || archivedExpanded {
                        Rectangle().fill(Theme.line).frame(height: 1)
                        ForEach(archived) { e in
                            ListItemRow(entry: e, expanded: expandAll ? false : expanded.contains(e.id), toggle: { expanded.toggle(e.id) }, act: act)
                            Rectangle().fill(Theme.line).frame(height: 1)
                        }
                    }
                }
            }
        }
    }

    /// Run a server action, showing its failure under the list.
    private func act(_ work: @escaping () async throws -> Void) {
        error = nil
        Task {
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}

/// One Project/Session: chevron, check, title, branch chip and status or "done …", its "3/5", then archive/restore
/// and chat (or reopen) on the right. Expanded, its plan's sub-todos and Workers below.
struct ListItemRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var entry: ListEntry
    var expanded: Bool
    var toggle: () -> Void
    var act: (@escaping () async throws -> Void) -> Void
    @State private var hovering = false

    private var plan: ProjectPlan? {
        switch entry {
        case .live(let o): return store.plan(for: o)
        case .closed(let c): return c.plan
        }
    }

    private var workers: [SpawnedAgent] {
        if case .live(let o) = entry { return o.spawned }
        return []
    }

    private var hasChildren: Bool { !(plan?.allTodos.isEmpty ?? true) || !workers.isEmpty }

    private var title: String {
        switch entry {
        case .live(let o): return plan?.title ?? o.displayName
        case .closed(let c): return plan?.title ?? c.name
        }
    }

    /// The harness its mark shows: the live tab's, or the one a closed Session ran on.
    private var harness: String {
        switch entry {
        case .live(let o): return o.harnessId
        case .closed(let c): return Harness.id(nil, kind: c.agentKind)
        }
    }

    private var state: TodoState {
        switch entry {
        case .live(let o): return TodoState.of(o, plan: plan)
        case .closed: return .done
        }
    }

    private var fraction: String {
        let p: ItemProgress? = {
            switch entry {
            case .live(let o): return o.progress
            case .closed(let c): return c.progress
            }
        }()
        if let p, p.total > 0 { return "\(p.done)/\(p.total)" }
        if case .live = entry, let plan { return ProjectSummary.fraction(plan) }
        return ""
    }

    var body: some View {
        let _ = RenderProbe.hit("todoRow")
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Button(action: toggle) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.textFaint).frame(width: 12, height: 20).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .opacity(hasChildren ? 1 : 0)
                .disabled(!hasChildren)
                .help(expanded ? "Hide its plan" : "Show its plan")

                Button(action: open) {
                    HStack(spacing: 10) {
                        TodoCheck(state: state)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(title).font(Theme.font(13.5, .medium))
                                    .foregroundStyle(state == .done ? Theme.text : Theme.textStrong).lineLimit(1)
                                    .help(closedNote ?? title)
                                HarnessMark(harness: harness, size: 13)
                            }
                            .layoutPriority(1)
                            if entry.archivedAt != nil {
                                // Archived: both times on their own line, the branch under them.
                                subtitle
                                if let branch = entry.branch { BranchBadge(branch: branch, size: 10.5).frame(maxWidth: 180, alignment: .leading) }
                            } else if state == .done {
                                // Done: the time first, the branch chip gives way.
                                HStack(spacing: 6) {
                                    subtitle
                                    if let branch = entry.branch { BranchBadge(branch: branch, size: 10.5).frame(maxWidth: 130, alignment: .leading) }
                                }
                            } else {
                                HStack(spacing: 6) {
                                    if let branch = entry.branch {
                                        BranchBadge(branch: branch, size: 10.5).frame(maxWidth: 130, alignment: .leading).fixedSize(horizontal: false, vertical: true).layoutPriority(1)
                                    }
                                    subtitle
                                }
                            }
                        }
                        Spacer(minLength: 6)
                        Text(fraction).font(Theme.font(12.5)).foregroundStyle(Theme.text).monospacedDigit()
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                trailing
            }
            .padding(.vertical, 10)
            .padding(.horizontal, 2)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hovering ? Theme.ink1 : .clear))
            .onHover { hovering = $0 }
            .motion(Motion.quick, value: hovering)
            .contextMenu { menu }

            if expanded && hasChildren {
                TodoChildren(plan: plan, workers: workers, open: openSession)
                    .padding(.leading, 20)
                    .padding(.bottom, 8)
            }
        }
    }

    /// "Closed automatically: PR merged to main" for a closed one.
    private var closedNote: String? {
        guard case .closed(let c) = entry else { return nil }
        return "\(c.auto ? "Closed automatically" : "Closed") \(Fmt.exact(c.closedAt)): \(c.reason)"
    }

    @ViewBuilder private var subtitle: some View {
        if let archived = entry.archivedAt {
            HStack(spacing: 0) {
                if let done = entry.completedAt { DoneStamp(at: done, size: 12.5); Text(" · ").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint) }
                DoneStamp(label: "archived", at: archived, size: 12.5)
            }
            .minimumScaleFactor(0.85)
        } else if let done = entry.completedAt, state == .done {
            DoneStamp(at: done, size: 12.5)
                .fixedSize()
                .layoutPriority(2)
        } else if case .live(let o) = entry {
            Text(ProjectSummary.subtitle(o, plan: plan, prompt: store.prompts[o.leadPaneId], pr: store.reviewPR(for: o)))
                .font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
        }
    }

    /// Archive (done rows, on hover) or Restore (archived rows), then chat for a live tab or Reopen for a closed one.
    @ViewBuilder private var trailing: some View {
        HStack(spacing: 6) {
            if entry.archivedAt != nil {
                SmallButton(title: "Restore") { act { try await store.api.unarchiveItem(entry.itemId) } }
            } else if entry.isDone && (hovering || snapshot) {
                Button { act { try await store.api.archiveItem(entry.itemId) } } label: {
                    Image(systemName: "archivebox").font(.system(size: 12)).foregroundStyle(Theme.icon)
                }
                .buttonStyle(.plain)
                .help("Archive")
            }
            switch entry {
            case .live(let o):
                if hovering && !snapshot { OpenInSideChatButton(paneId: o.leadPaneId) }
                Image(systemName: "bubble.left").font(.system(size: 12)).foregroundStyle(Theme.icon)
            case .closed(let c):
                if entry.archivedAt == nil && (hovering || snapshot) {
                    Button { reopen(c) } label: { Image(systemName: "arrow.uturn.backward").font(.system(size: 12)).foregroundStyle(Theme.icon) }
                        .buttonStyle(.plain)
                        .help("Reopen: a new tab, same folder, same conversation")
                }
            }
        }
        .padding(.leading, 4)
    }

    @ViewBuilder private var menu: some View {
        if case .live(let o) = entry {
            Button("Open chat") { store.openSession(o.id) }
            OpenInSideChatMenuItem(paneId: o.leadPaneId)
        }
        if case .closed(let c) = entry {
            Button("Show transcript") { store.openClosed(c) }
            Button("Reopen") { reopen(c) }
        }
        if entry.archivedAt != nil {
            Button("Restore") { act { try await store.api.unarchiveItem(entry.itemId) } }
        } else {
            Button(entry.isDone ? "Archive" : "Archive (not done)") { act { try await store.api.archiveItem(entry.itemId) } }
        }
    }

    private func open() { openSession(nil) }

    /// The Session's chat: a live one's tab, or a closed one's transcript (read-only, with Reopen). `todoId` is the
    /// sub-todo or Worker row it was opened from, highlighted in its Todos.
    private func openSession(_ todoId: String?) {
        switch entry {
        case .live(let o): store.openSession(o.id, todo: todoId)
        case .closed(let c): store.openClosed(c, todo: todoId)
        }
    }

    private func reopen(_ c: ClosedSession) {
        act { try await store.api.reopenClosed(id: c.id) }
    }
}

/// A quiet text button ("Restore").
struct SmallButton: View {
    var title: String
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            Text(title).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 10).padding(.vertical, 4)
                // Aqua: an outlined capsule.
                .background(Capsule().strokeBorder(Theme.line))
                .contentShape(Capsule())
        }
        .buttonStyle(CardPressStyle())
    }
}

/// A row's sub-todos: its plan's todos (with a wave label when there is more than one wave), each with its live Worker
/// under it, then Workers no todo names.
struct TodoChildren: View {
    @Environment(AppStore.self) private var store
    var plan: ProjectPlan?
    var workers: [SpawnedAgent]
    /// Opens the Session's chat, with the todo (by id) it was opened from; nil in snapshots.
    var open: ((String?) -> Void)? = nil

    var body: some View {
        let waves = plan?.waves.filter { !$0.todos.isEmpty } ?? []
        let named = Set(waves.flatMap(\.todos).compactMap(\.paneId))
        let loose = workers.filter { !named.contains($0.paneId) }
        VStack(alignment: .leading, spacing: 0) {
            ForEach(waves) { w in
                if waves.count > 1 {
                    HStack(spacing: 6) {
                        Text("Wave \(w.n)").font(Theme.font(11, .semibold)).foregroundStyle(Theme.textFaint)
                        if !w.summary.isEmpty { Text(w.summary).font(Theme.font(11)).foregroundStyle(Theme.textFaint).lineLimit(1) }
                        Spacer(minLength: 4)
                        if let at = w.completedAt { DoneStamp(at: at, size: 11) }
                    }
                    .padding(.top, 6).padding(.bottom, 2)
                }
                ForEach(w.todos) { t in
                    SubTodoRow(todo: t, open: open.map { f in { f(t.id) } })
                    if let pane = t.paneId, let worker = workers.first(where: { $0.paneId == pane }) {
                        WorkerRow(worker: worker, open: open.map { f in { f(t.id) } }).padding(.leading, 22)
                    }
                }
            }
            if !loose.isEmpty {
                if !waves.isEmpty {
                    Text("Workers").font(Theme.font(11, .semibold)).foregroundStyle(Theme.textFaint).padding(.top, 6).padding(.bottom, 2)
                }
                ForEach(loose) { WorkerRow(worker: $0, open: open.map { f in { f(nil) } }) }
            }
        }
    }
}

/// "✓ R01  wire types           done 2:14 PM".
struct SubTodoRow: View {
    var todo: Todo
    /// Opens its Session's chat with this todo highlighted.
    var open: (() -> Void)? = nil

    var body: some View {
        let state = TodoState.of(todo)
        HStack(spacing: 8) {
            TodoCheck(state: state, size: 12)
            Text(todo.id).font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint).lineLimit(1).fixedSize()
            Text(todo.title).font(Theme.font(12.5)).foregroundStyle(state == .done ? Theme.text : Theme.textStrong).lineLimit(1)
            Spacer(minLength: 6)
            if state == .done, let at = todo.completedAt {
                DoneStamp(at: at, size: 11.5)
            } else if let pr = todo.pr {
                Text("#\(pr)").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
            } else if let meta = todo.meta {
                Text(meta).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
            }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
        .onTapGesture { open?() }
        .contextMenu { if let pane = todo.paneId { OpenInSideChatMenuItem(paneId: pane) } }
        .help(todo.detail ?? todo.title)
    }
}

/// A live Worker under its todo: its status and topic; opens the Project's chat.
struct WorkerRow: View {
    var worker: SpawnedAgent
    var open: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 8) {
            TodoCheck(state: TodoState.of(worker), size: 10)
            HarnessMark(harness: worker.harnessId, size: 12)
            Text(worker.topic?.isEmpty == false ? worker.topic! : "\(worker.kind) \(worker.role ?? "worker")")
                .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
            Spacer(minLength: 6)
            Text(worker.status.rawValue).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .onTapGesture { open?() }
        .contextMenu { OpenInSideChatMenuItem(paneId: worker.paneId) }
    }
}
