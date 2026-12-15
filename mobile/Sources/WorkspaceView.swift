import SwiftUI

/// One Workspace's Sessions as a todo list, grouped by whose turn it is (a project page's "Todo" view; the Workspace
/// agent is its "Chat" view). Each Session opens its plan. Read-only: closing, merging and spawning stay on the Mac (a Needs-you card's PR merges from the card, CardMerge.swift).
struct WorkspaceView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    /// Opens the inbox filtered to this project (the aqua field's "See all").
    var showInbox: () -> Void = {}
    /// The Session the inbox jumped to, tinted for a moment so the eye finds it.
    @State private var highlight: String?
    @State private var target: String?

    var body: some View {
        if let ws = store.workspace(workspaceId) {
            let groups = Self.groups(ws)
            let needs = groups.first { $0.title == "Inbox" }
            // The project's Needs-you cards (the attention feed): the aqua field at the top of the page.
            let cards = store.needsYou(workspaceId)
            // The Mac's "Closed & archived" (ClosedArchived.entries): every closed Session plus the live ones that
            // were archived away, newest first by when each was archived or closed.
            let entries = (ws.closedSessions.map(ClosedEntry.closed) +
                           ws.orchestrators.filter { !$0.isWorkspaceAgent && $0.archivedAt != nil }.map(ClosedEntry.live))
                .sorted { $0.recency > $1.recency }
            ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    // No title or subtitle: the header says which Workspace.
                    // Aqua: what needs you is the full-width aqua field: the count, the current card as a paper card,
                    // then the queue. Nothing waiting: no field, no aqua. From the live feed (SSE), not the todos route.
                    if !cards.isEmpty {
                        NeedsField(count: cards.count) {
                            Button("See all", action: showInbox).buttonStyle(OnNeedsButtonStyle())
                        } content: {
                            NeedsYouDeck(items: cards, showsQueue: true)
                        }
                        .padding(.horizontal, -Theme.Space.margin)
                        .motionTransition(Motion.item)
                    }
                    // "Needs you" is a card of its own, first: whose turn it is matters more than anything below it.
                    if let needs { NeedsYouCard(items: needs.items, highlight: highlight).motionTransition(Motion.item) }
                    // One combined todo list: each live Session's todos with its PR chips (WorkspaceTodoList.swift).
                    // Nothing until the first read, or from a server without the route: the Session groups below stay.
                    if let todos = store.workspaceTodos[workspaceId], !todos.sessions.isEmpty {
                        WorkspaceTodoList(todos: todos).motionTransition(Motion.item)
                    }
                    if groups.isEmpty && store.workspaceTodos[workspaceId]?.sessions.isEmpty != false {
                        Text("No open Sessions. Ask the Workspace agent in Chat to start one.")
                            .font(.callout).foregroundStyle(Theme.text2)
                            .padding(.top, 24)
                            .motionTransition(Motion.item)
                    }
                    // What the Sessions raised, open or merged (PullRequestsSection.swift): right under what needs you.
                    PullRequestsSection(workspaceId: workspaceId)
                    ForEach(groups.filter { $0.title != "Inbox" }, id: \.title) { g in
                        VStack(alignment: .leading, spacing: 8) {
                            SectionHeader(title: g.title, count: g.items.count)
                            VStack(spacing: 0) {
                                ForEach(Array(g.items.enumerated()), id: \.element.id) { i, o in
                                    if i > 0 { Divider().overlay(Theme.line).padding(.leading, 36) }
                                    NavigationLink(value: ProjectRoute.session(o.id)) { SessionRow(orchestrator: o) }
                                        .buttonStyle(.plain)
                                        // Aqua: the "found it" tint is ink (`accentSoft`); aqua is kept for what waits on you.
                                        .background(highlight == o.id ? Theme.accentSoft : .clear)
                                        .id(o.id)
                                        .motionTransition(Motion.item)
                                }
                            }
                            .card(radius: Theme.Radius.card)
                        }
                        .motionTransition(Motion.item)
                    }
                    // Reminders and routines watching this project (read-only; snooze/cancel stay on the Mac).
                    if let scheduled = ws.scheduled, !scheduled.reminders.isEmpty || !scheduled.routines.isEmpty || !scheduled.finishedReminders.isEmpty || !scheduled.finishedRoutines.isEmpty {
                        ScheduledSection(workspace: ws)
                    }
                    // Prod watch sources (ProdWatchSection.swift): status only, from SSE; connecting is the Mac's.
                    ProdWatchSection(workspaceId: workspaceId)
                    // Skills (SkillsView.swift): this Workspace's project and user skills, read-only.
                    NavigationLink { SkillsView(workspaceId: workspaceId) } label: {
                        HStack {
                            Label("Skills", systemImage: "sparkles").foregroundStyle(Theme.text)
                            Spacer()
                            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text3)
                        }
                        .padding(.horizontal, 14).frame(minHeight: 44)
                        .card(radius: Theme.Radius.card)
                    }
                    .buttonStyle(.plain)
                    if !entries.isEmpty {
                        ClosedSessionsGroup(entries: Array(entries.prefix(15)))
                            .motionTransition(Motion.item)
                    }
                }
                // Sessions change group (working → needs you → done), cards arrive and are answered: rows and
                // groups move, enter and leave through `Motion`.
                .motion(value: groups.map { $0.title + ":" + $0.items.map(\.id).joined(separator: ",") })
                .motion(value: cards.isEmpty)
                .motion(Motion.quick, value: highlight)
                .padding(.horizontal, Theme.Space.margin)
                .padding(.top, 6)
                .padding(.bottom, 20)
            }
            .background(Theme.bg)
            .refreshable { await store.refresh(); await store.loadWorkspacePrs(workspaceId); await store.loadWorkspaceTodos(workspaceId) }
            // Once a minute while the page is up; the server answers from its cache.
            .task(id: workspaceId) {
                while !Task.isCancelled {
                    await store.loadWorkspacePrs(workspaceId)
                    await store.loadWorkspaceTodos(workspaceId)
                    try? await Task.sleep(for: .seconds(60))
                }
            }
            // A Session's list changed: read the combined list again (SSE carries the Sessions, not this view).
            .task(id: Self.signature(ws)) { await store.loadWorkspaceTodos(workspaceId) }
            // The inbox's Open: take the Session to scroll to and hand `focus` back...
            .onChange(of: store.focus?.token, initial: true) { _, _ in
                guard let f = store.focus, f.workspaceId == workspaceId, f.mode == .todo else { return }
                store.focus = nil
                target = f.orchestratorId
            }
            // ...then scroll to it and tint it briefly.
            .task(id: target) {
                guard let id = target else { return }
                // Let the page finish switching to Todo before scrolling the lazy list.
                try? await Task.sleep(for: .milliseconds(250))
                withAnimation(Motion.page) { proxy.scrollTo(id, anchor: .center) }
                withAnimation(Motion.standard) { highlight = id }
                try? await Task.sleep(for: .seconds(1.6))
                withAnimation(Motion.page) { if highlight == id { highlight = nil } }
                target = nil
            }
            }
        } else {
            ContentUnavailableView("Workspace gone", systemImage: "questionmark.folder")
        }
    }

    struct Group { var title: String; var items: [Orchestrator] }

    /// Changes whenever a live Session's todos do.
    static func signature(_ ws: Workspace) -> String {
        let lists = ws.orchestrators.map { (o: Orchestrator) -> String in
            let items = o.todos.map { (t: SessionTodo) -> String in t.id + t.status.rawValue + t.title }
            return o.id + ":" + items.joined(separator: ";")
        }
        return lists.joined(separator: ",")
    }

    /// The status sentence's first part: "10 Sessions, 2 working." ("none working" when idle, "No open Sessions.").
    static func sentence(_ ws: Workspace) -> String {
        let active = WorkspacesView.active(ws)
        guard !active.isEmpty else { return "No open Sessions." }
        let working = active.filter { $0.status == .working }.count
        return "\(active.count) \(active.count == 1 ? "Session" : "Sessions"), \(working == 0 ? "none" : "\(working)") working."
    }

    /// The sentence's last part: the Workspace agent in words ("Workspace agent idle").
    static func agentWords(_ status: WorkspaceAgentStatus) -> String {
        switch status {
        case .working: return "Workspace agent working"
        case .waiting: return "Workspace agent waiting on you"
        case .starting: return "Workspace agent starting"
        case .error: return "Workspace agent error"
        case .idle: return "Workspace agent idle"
        default: return "Workspace agent off"
        }
    }

    static func groups(_ ws: Workspace) -> [Group] {
        let sessions = ws.orchestrators.filter { !$0.isWorkspaceAgent && $0.archivedAt == nil }
        let needs = sessions.filter { $0.completedAt == nil && ($0.needsYou || $0.phase == .needsYou) }
        let working = sessions.filter { $0.completedAt == nil && !needs.contains($0) && $0.status == .working }
        let review = sessions.filter { $0.completedAt == nil && !needs.contains($0) && !working.contains($0) && $0.phase == .readyForReview }
        let rest = sessions.filter { $0.completedAt == nil && !needs.contains($0) && !working.contains($0) && !review.contains($0) }
        let done = sessions.filter { $0.completedAt != nil }
        return [
            Group(title: "Inbox", items: needs),
            Group(title: "Working", items: working),
            Group(title: "Ready for review", items: review),
            Group(title: "Idle", items: rest),
            Group(title: "Done", items: done),
        ].filter { !$0.items.isEmpty }
    }
}

struct SessionRow: View {
    let orchestrator: Orchestrator

    var body: some View {
        let o = orchestrator
        let finished = o.completedAt != nil
        HStack(spacing: 12) {
            StatusDot(orchestrator: o)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(o.displayName).font(.callout.weight(.medium)).lineLimit(2)
                        .strikethrough(finished).foregroundStyle(finished ? Theme.text2 : Theme.text)
                    HarnessMark(harness: o.harnessId, size: 13).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2 }
                    if o.session?.cloud != nil { Text("☁︎").font(.caption).foregroundStyle(Theme.text2).accessibilityLabel("Cloud") }
                    ExecutionMark(execution: o.execution, size: 11)
                }
                if let why = o.execution?.whyLine { Text(why).font(.caption2).foregroundStyle(Theme.text3).lineLimit(2) }
                HStack(spacing: 8) {
                    if let pr = o.plan?.pullRequests.last {
                        PRPill(number: pr.number, state: pr.state)
                    } else if let branch = o.session?.branch ?? o.plan?.branch {
                        Text(branch).font(.caption.monospaced()).lineLimit(1).foregroundStyle(Theme.text3)
                    }
                    if let tag = o.labelTag { Pill(text: tag, color: .secondary) }
                }
            }
            Spacer(minLength: 8)
            if let p = o.progress, p.total > 0 {
                ProgressMeter(done: p.done, total: p.total)
            }
            Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text3)
        }
        .padding(.vertical, 10).padding(.leading, 16).padding(.trailing, 14)
        .frame(minHeight: 60)
        .contentShape(Rectangle())
    }
}

/// A plan's progress: a 32×4 bar and "3/5".
struct ProgressMeter: View {
    let done: Int
    let total: Int
    var body: some View {
        HStack(spacing: 6) {
            Capsule().fill(Theme.surface3).frame(width: 32, height: 4)
                .overlay(alignment: .leading) {
                    // Aqua: progress is ink, not a colour.
                    Capsule().fill(Theme.accent).frame(width: 32 * CGFloat(min(done, total)) / CGFloat(max(total, 1)), height: 4)
                }
            Text("\(done)/\(total)").font(.caption.monospaced()).foregroundStyle(Theme.text2)
                .contentTransition(.numericText())
        }
        .motion(value: done)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(done) of \(total) done")
    }
}

/// A pull request as a pill in its state's colour.
struct PRPill: View {
    let number: Int
    let state: PRState
    var body: some View {
        switch state {
        case .merged: Pill(text: "#\(number) merged", color: Theme.review, systemImage: "arrow.triangle.merge")
        case .closed: Pill(text: "#\(number) closed", color: .secondary, systemImage: "arrow.triangle.pull")
        case .draft: Pill(text: "#\(number) draft", color: .secondary, systemImage: "arrow.triangle.pull")
        default: Pill(text: "#\(number) open", color: Theme.review, systemImage: "arrow.triangle.pull")
        }
    }
}

/// A section's title with its count: "Working 2".
/// Aqua: the title is ink, semibold and tight (the mocks' section heads); the count is muted and rolls when it changes.
struct SectionHeader: View {
    let title: String
    var count: Int?
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title).font(.headline.weight(.bold)).tracking(-0.3).foregroundStyle(Theme.text)
            if let count {
                Text("\(count)").font(.subheadline.monospacedDigit()).foregroundStyle(Theme.text3)
                    .contentTransition(.numericText(value: Double(count)))
                    .motion(Motion.quick, value: count)
            }
        }
        .padding(.leading, 4)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A page's name, set very large and tight (the Aqua mocks' h1, at phone size): "Overview", a Workspace's name.
/// It shrinks to fit one line rather than wrap or truncate.
struct PageTitle: View {
    let title: String
    var size: CGFloat = 40

    init(_ title: String, size: CGFloat = 40) {
        self.title = title
        self.size = size
    }

    var body: some View {
        Text(title)
            .font(.system(size: size, weight: .bold))
            .tracking(-size * 0.05)
            .foregroundStyle(Theme.text)
            .lineLimit(1).minimumScaleFactor(0.5)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The one-line status sentence under a `PageTitle`: what is going on in ink, then "N need you." in `needsText` (left
/// out when nothing does, so the page has no aqua), then a muted tail ("Workspace agent idle").
struct StatusSentence: View {
    let text: String
    let needs: Int
    var trailing: String?

    init(_ text: String, needs: Int, trailing: String? = nil) {
        self.text = text
        self.needs = needs
        self.trailing = trailing
    }

    var body: some View {
        (Text(text).foregroundStyle(Theme.text).fontWeight(.medium)
         + Text(needs > 0 ? "  \(needs) \(needs == 1 ? "needs" : "need") you." : "").foregroundStyle(Theme.needsText).fontWeight(.semibold)
         + Text(trailing.map { "  " + $0 } ?? "").foregroundStyle(Theme.text2))
            .font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
            .contentTransition(.numericText())
            .motion(Motion.quick, value: needs)
            .motion(Motion.quick, value: text)
    }
}

/// A plain button whose label dims while pressed, eased with `Motion.quick` (cards and round icon buttons).
struct PressFadeButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// The Sessions waiting on you, each with what it is waiting on, its branch and how long it has waited. The phone
/// can't type into a Session, so the footer says how to answer.
/// Aqua: a hairline paper card like any other; what marks it is the aqua count badge in its header, each row's aqua
/// dot and its aqua kind badge (it no longer has an amber wash or edge).
struct NeedsYouCard: View {
    let items: [Orchestrator]
    /// A Session the inbox just jumped to.
    var highlight: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("Inbox").font(.headline.weight(.bold)).tracking(-0.3).foregroundStyle(Theme.text)
                Text("\(items.count)")
                    .font(.footnote.weight(.bold).monospacedDigit())
                    .padding(.horizontal, 7)
                    .frame(minWidth: 22, minHeight: 22)
                    .foregroundStyle(Theme.onNeeds)
                    .background(Theme.needs, in: Capsule())
                    .contentTransition(.numericText(value: Double(items.count)))
            }
            .padding(.top, 14).padding(.horizontal, 16).padding(.bottom, 10)
            .accessibilityAddTraits(.isHeader)
            ForEach(items) { o in
                Rectangle().fill(Theme.line).frame(height: Theme.hairline)
                NavigationLink(value: ProjectRoute.session(o.id)) { item(o) }.buttonStyle(.plain)
                    .background(highlight == o.id ? Theme.accentSoft : .clear)
                    .id(o.id)
                    .motionTransition(Motion.item)
            }
            Rectangle().fill(Theme.line).frame(height: Theme.hairline)
            Text("Answer in Chat: the Workspace agent passes it on.")
                .font(.footnote).foregroundStyle(Theme.text2)
                .padding(.top, 10).padding(.horizontal, 16).padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: Theme.Radius.card)
        .motion(value: items.map(\.id))
    }

    private func item(_ o: Orchestrator) -> some View {
        let ask = Self.ask(o)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Circle().fill(Theme.needs).frame(width: 8, height: 8)
                Text(o.displayName).font(.callout.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2)
                Spacer(minLength: 8)
                Pill(text: (o.labelTag ?? "question").capitalized, color: Theme.needs)
            }
            if let ask {
                Text(ask).font(.subheadline).foregroundStyle(Theme.text2)
                    .padding(.leading, 18).padding(.top, 6)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                if let branch = o.session?.branch ?? o.plan?.branch {
                    Text(branch).font(.caption.monospaced()).lineLimit(1)
                }
                Spacer(minLength: 8)
                if let at = o.lastActivityAt {
                    Text(Date(timeIntervalSince1970: at / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                        .font(.caption)
                }
            }
            .foregroundStyle(Theme.text3)
            .padding(.leading, 18).padding(.top, 8)
        }
        .padding(.top, 12).padding(.horizontal, 16).padding(.bottom, 13)
        .contentShape(Rectangle())
    }

    /// What it's waiting on, from its plan: the first blocked todo's detail (or title). The state carries no question
    /// text of its own, so a Session without a blocked todo shows only its name.
    static func ask(_ o: Orchestrator) -> String? {
        let todos = (o.plan?.waves ?? []).flatMap(\.todos)
        guard let t = todos.first(where: { $0.status == .blocked }) ?? todos.first(where: { $0.status == .review }) else { return nil }
        return t.detail ?? t.title
    }
}

/// One row in the "Closed" group: a closed Session (archived or not), or a live Session that was archived
/// (`ClosedArchived.entries` on the Mac — live Sessions that aren't archived are above, in their groups).
enum ClosedEntry: Identifiable {
    case closed(ClosedSession)
    case live(Orchestrator)

    var id: String {
        switch self {
        case .closed(let c): return "closed:\(c.id)"
        case .live(let o): return "live:\(o.id)"
        }
    }

    /// Sort key: when it was archived, else when it closed (newest first, as on the Mac).
    var recency: Double {
        switch self {
        case .closed(let c): return c.archivedAt ?? c.closedAt
        case .live(let o): return o.archivedAt ?? 0
        }
    }

    var archived: Bool {
        switch self {
        case .closed(let c): return c.archivedAt != nil
        case .live: return true
        }
    }
}

/// Recently closed Sessions and archived items, folded to one row with a count; open it to see them.
struct ClosedSessionsGroup: View {
    let entries: [ClosedEntry]
    @State private var open = false

    var body: some View {
        VStack(spacing: 0) {
            Button {
                withAnimation(Motion.standard) { open.toggle() }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.done)
                    Text("Closed").font(.callout.weight(.medium)).foregroundStyle(Theme.text)
                    Text("\(entries.count)").font(.callout).foregroundStyle(Theme.text3)
                    Spacer()
                    Image(systemName: "chevron.down").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text3)
                        .rotationEffect(.degrees(open ? 180 : 0))
                }
                .padding(.horizontal, 16).frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                ForEach(entries) { e in
                    Divider().overlay(Theme.line).padding(.leading, 44)
                    row(e).motionTransition(Motion.item)
                }
            }
        }
        .card(radius: Theme.Radius.card)
    }

    /// A closed row opens its read-only transcript (ClosedSessionView); an archived live one opens its Session page.
    @ViewBuilder
    private func row(_ e: ClosedEntry) -> some View {
        switch e {
        case .closed(let c):
            NavigationLink(value: ProjectRoute.closed(c.id)) { rowBody(icon: e.archived ? "archivebox" : "checkmark.circle.fill",
                                                                      name: c.name, detail: c.branch, archived: e.archived) }
                .buttonStyle(.plain)
        case .live(let o):
            NavigationLink(value: ProjectRoute.session(o.id)) { rowBody(icon: "archivebox", name: o.displayName,
                                                                       detail: o.session?.branch, archived: true) }
                .buttonStyle(.plain)
        }
    }

    private func rowBody(icon: String, name: String, detail: String?, archived: Bool) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon).foregroundStyle(Theme.done.opacity(0.6))
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.subheadline).strikethrough(!archived).foregroundStyle(Theme.text2)
                if let detail { Text(detail).font(.caption.monospaced()).foregroundStyle(Theme.text3) }
            }
            Spacer()
            if archived { Pill(text: "Archived", color: .secondary) }
            Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text3)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .contentShape(Rectangle())
    }
}

struct StatusDot: View {
    let orchestrator: Orchestrator
    var body: some View {
        let o = orchestrator
        let working = o.completedAt == nil && !(o.needsYou || o.phase == .needsYou) && o.status == .working
        let color: Color = o.completedAt != nil ? Theme.done
            : (o.needsYou || o.phase == .needsYou) ? Theme.needs
            : o.status == .working ? Theme.working
            : o.phase == .readyForReview ? Theme.review
            : Theme.idle
        Circle().fill(color).frame(width: 8, height: 8)
            // Working gets a soft halo: the only "live" cue, and it needs no animation.
            .background { if working { Circle().fill(Theme.working.opacity(0.24)).padding(-3) } }
            // The dot changes colour with the Session's state (Aqua: eased, `Motion.quick`).
            .motion(Motion.quick, value: color)
    }
}

/// A Session's page, opened by tapping it in the Todo list (or a Needs-you card): its own chat with its Lead agent, the
/// same `ChatView` as the project's Chat (live through `messages`, newest at the bottom, images inline), and a composer
/// that sends to that agent. A header keeps the todo in view (status, its current todo, branch or PR, progress);
/// **Plan** opens its waves, todos and PRs.
struct SessionView: View {
    @Environment(MobileStore.self) private var store
    let orchestrator: Orchestrator
    @State private var showPlan = false

    var body: some View {
        let o = orchestrator
        ChatView(workspaceId: o.workspaceId, target: .session(o.id), agentName: o.displayName, placeholder: "Message \(o.displayName)")
            .safeAreaInset(edge: .top, spacing: 0) { SessionContextBar(orchestrator: o) }
            .background(Theme.bg)
            .navigationTitle(o.displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Todos") { showPlan = true }.disabled(o.plan == nil && o.todos.isEmpty)
                }
            }
            .sheet(isPresented: $showPlan) {
                NavigationStack {
                    SessionPlanList(plan: o.plan, todos: o.todos, status: o.phase?.rawValue ?? o.status.rawValue, branch: o.session?.branch, progress: o.progress)
                        .navigationTitle("Todos").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showPlan = false } } }
                }
                .presentationDetents([.medium, .large])
            }
    }
}

/// The todo you came from, above its chat: status dot, the todo it's on now (or its status), PR or branch, progress.
struct SessionContextBar: View {
    let orchestrator: Orchestrator

    var body: some View {
        let o = orchestrator
        let currentItem = o.todos.first { $0.status == .inProgress && $0.parentId == nil }
        let current = o.plan?.waves.flatMap(\.todos).first { $0.status == .blocked } ?? o.plan?.waves.flatMap(\.todos).first { $0.status == .running }
        let currentTitle = current?.title ?? currentItem?.title
        HStack(spacing: 10) {
            StatusDot(orchestrator: o)
            HarnessMark(harness: o.harnessId, size: 14)
            VStack(alignment: .leading, spacing: 2) {
                Text(currentTitle ?? (o.phase?.rawValue ?? o.status.rawValue).replacingOccurrences(of: "-", with: " ").capitalized)
                    .font(.footnote.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                if let pr = o.plan?.pullRequests.last {
                    PRPill(number: pr.number, state: pr.state)
                } else if let branch = o.session?.branch ?? o.plan?.branch {
                    Text(branch).font(.caption2.monospaced()).lineLimit(1).foregroundStyle(Theme.text3)
                }
            }
            Spacer(minLength: 8)
            if let p = o.progress, p.total > 0 { ProgressMeter(done: p.done, total: p.total) }
        }
        .padding(.horizontal, Theme.Space.margin).padding(.vertical, 8)
        .background(Theme.bg)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
    }
}

/// A closed Session from the Todo list's "Closed" group: its transcript in the same `ChatView`, read-only, with
/// **Reopen** where the composer would be. Reopening starts an agent, which the phone can't do itself, so it asks the
/// Workspace agent to (its `reopen_session`), and the reopened tab shows up in the Todo list.
struct ClosedSessionView: View {
    @Environment(MobileStore.self) private var store
    let closed: ClosedSession
    @State private var asked = false
    @State private var showPlan = false

    var body: some View {
        let c = closed
        ChatView(workspaceId: c.workspaceId, target: .closed(c.id), agentName: c.name, footer: AnyView(reopenBar))
            .background(Theme.bg)
            .navigationTitle(c.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Plan") { showPlan = true }.disabled(c.plan == nil)
                }
            }
            .sheet(isPresented: $showPlan) {
                NavigationStack {
                    SessionPlanList(plan: c.plan, status: "closed", branch: c.branch, progress: c.progress)
                        .navigationTitle("Plan").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showPlan = false } } }
                }
                .presentationDetents([.medium, .large])
            }
    }

    private var reopenBar: some View {
        HStack(spacing: 12) {
            Image(systemName: "lock").foregroundStyle(Theme.text3)
            VStack(alignment: .leading, spacing: 2) {
                Text("Closed · read-only").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text)
                Text(asked ? "Asked the Workspace agent to reopen it." : closed.reason)
                    .font(.caption).foregroundStyle(Theme.text3).lineLimit(2)
            }
            Spacer(minLength: 8)
            Button(asked ? "Asked" : "Reopen") {
                withAnimation(Motion.quick) { asked = true }
                Task { await store.askToReopen(closed) }
            }
            .buttonStyle(CapsuleButtonStyle())
            .disabled(asked)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .card()
        .padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 10)
        .background(Theme.bg)
    }
}

/// A Session's todo list and its plan as reported through `report_plan`: waves of todos and its PRs (the Session page's **Todos** sheet).
struct SessionPlanList: View {
    let plan: ProjectPlan?
    /// The Session's own todo list (`todo_*` tools), above its reported plan.
    var todos: [SessionTodo] = []
    let status: String
    var branch: String?
    var progress: ItemProgress?

    var body: some View {
        List {
            Section {
                LabeledContent("Status", value: status)
                if let b = branch { LabeledContent("Branch") { Text(b).font(.caption.monospaced()) } }
                if let p = progress, p.total > 0 { LabeledContent("Progress", value: "\(p.done) of \(p.total)") }
            }
            if !todos.isEmpty { SessionTodoSections(todos: todos) }
            if let plan {
                ForEach(plan.waves) { wave in
                    Section("Wave \(wave.n) · \(wave.status.rawValue)") {
                        if !wave.summary.isEmpty { Text(wave.summary).font(.caption).foregroundStyle(.secondary) }
                        ForEach(wave.todos) { t in
                            HStack(alignment: .top) {
                                Image(systemName: icon(t.status)).foregroundStyle(color(t.status))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(t.title).font(.subheadline)
                                    if let d = t.detail { Text(d).font(.caption).foregroundStyle(.secondary) }
                                }
                            }
                        }
                    }
                }
                if !plan.pullRequests.isEmpty {
                    Section("Pull requests") {
                        ForEach(plan.pullRequests) { pr in
                            if let s = pr.url, let url = URL(string: s) {
                                Link("#\(pr.number) \(pr.title)", destination: url)
                            } else {
                                Text("#\(pr.number) \(pr.title)")
                            }
                        }
                    }
                }
            } else if todos.isEmpty {
                Section { Text("No todos or plan reported yet.").foregroundStyle(.secondary) }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bg)
    }

    private func icon(_ s: TodoStatus) -> String {
        switch s {
        case .merged: return "checkmark.circle.fill"
        case .running: return "circle.dotted.circle"
        case .review: return "eye.circle"
        case .blocked, .failed: return "exclamationmark.circle"
        default: return "circle"
        }
    }

    private func color(_ s: TodoStatus) -> Color {
        switch s {
        case .merged: return Theme.done
        case .running: return Theme.working
        case .review: return Theme.review
        case .blocked, .failed: return Theme.destructive
        default: return Theme.text3
        }
    }
}
