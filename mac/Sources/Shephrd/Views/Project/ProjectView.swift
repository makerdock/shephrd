import AppKit
import SwiftUI

/// Tab 02: one Project. Header and wave progress on top; chat (or voice mode) with the Project agent on the left;
/// Todos by wave, Pull requests and the root-branch → main footer on the right.
/// Aqua redesign (mock `app-session.html`): the header and the wave bars now sit INSIDE the chat column, above the
/// chat, and the detail column runs the window's full height on the sidebar's ground (`Theme.canvas`, the mock's
/// `.det`), each of its sections under a bold head with an ink rule (`DetailHead`).
struct ProjectView: View {
    @Environment(AppStore.self) private var store
    @Environment(LayoutPrefs.self) private var layout
    var workspace: Workspace
    var orchestrator: Orchestrator

    /// The detail column's width and visibility (`layout.project.*`); the chat takes the rest.
    private var detailPrefs = DetailColumnPrefs("project")

    init(workspace: Workspace, orchestrator: Orchestrator) {
        self.workspace = workspace
        self.orchestrator = orchestrator
    }

    var body: some View {
        let plan = store.plan(for: orchestrator)
        let inVoice = store.voice?.orchestratorId == orchestrator.id
        let chatPane = store.chatPane(for: orchestrator)
        let column = detailPrefs.column
        GeometryReader { geo in
            if !inVoice, let takeover = store.takeovers[chatPane] {
                // Taken over: the terminal is the page. The details column floats over it on demand.
                TakeoverStage(
                    session: takeover,
                    open: layout.takeoverDetailOpen,
                    needsYou: store.attentionItems(orchestrator.workspaceId).contains { $0.orchestratorId == orchestrator.id },
                    total: geo.size.width,
                    onExit: { store.endTakeover(paneId: chatPane) },
                    onToggle: { layout.toggleTakeoverDetail() }
                ) { detailColumn(plan: plan, chatPane: chatPane) }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
            // Chat first: it takes what the detail column (default ~28% of the width, 360–420 pt, draggable) leaves.
            ChatDetailSplit(column: column, total: geo.size.width) {
                VStack(alignment: .leading, spacing: 0) {
                    ProjectHeader(orchestrator: orchestrator, plan: plan, detail: column, total: geo.size.width)
                    if let plan, plan.totalCount > 0 {
                        WaveProgress(plan: plan)
                            .padding(.horizontal, ProjectHeader.margin)
                            .padding(.top, 20)
                            .motionTransition(Motion.item)
                    }
                    // Settings → General → Agents changed since this Session started: a quiet strip, never a modal.
                    OutdatedBannerHost(orchestratorId: orchestrator.id)
                        .padding(.horizontal, ProjectHeader.margin)
                        .padding(.top, 12)
                    VStack(spacing: 0) {
                        AgentHeader(orchestrator: orchestrator, plan: plan, inVoice: inVoice, chatPane: chatPane)
                            // Without the detail column beside it, keep the window's 32 pt margin on the right too.
                            // (Aqua redesign: the margin is `ProjectHeader.margin` on both sides, with or without the column.)
                            .padding(.trailing, ProjectHeader.margin)
                        // The chat itself (transcript, composer) belongs to `ChatView`; this page only places it.
                        Group {
                            if inVoice {
                                ProjectVoiceColumn()
                                    .motionTransition(Motion.pageSwap)
                            } else {
                                ChatView(
                                    paneId: chatPane,
                                    orchestrator: orchestrator,
                                    placeholder: chatPane == orchestrator.leadPaneId ? "Message the \(agentName)…"
                                        : "Message @\(orchestrator.agents.first { $0.paneId == chatPane }?.handle ?? "agent")…",
                                    // No hint line under the composer (removed at the user's request, as in the side chat and the
                                    // Workspace agent): the placeholder says who you are writing to; @-mentions still work.
                                    hint: "",
                                    mentionables: mentionables(plan),
                                    maxWidth: .infinity,
                                    horizontalPadding: 0,
                                    // The scroller sits in the gutter beside the divider, not over the cards.
                                    scrollGutter: ProjectHeader.margin,
                                    onMic: { store.startVoice(orchestratorId: orchestrator.id, topic: "What should we align on for \(plan?.title ?? orchestrator.displayName)?") }
                                )
                                .motionTransition(Motion.pageSwap)
                            }
                        }
                    }
                    .padding(.leading, ProjectHeader.margin)
                    .padding(.top, 18)
                    // Entering or leaving voice mode swaps the chat for the voice stage.
                    .motion(Motion.page, value: inVoice)
                }
                .motion(Motion.standard, value: plan.map { $0.totalCount > 0 } ?? false)
            } detail: {
                detailColumn(plan: plan, chatPane: chatPane)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
    }

    /// The details column: this Session's cards, todos, PRs, artifacts and agents. Beside the chat, or (taken over) floating over the terminal.
    @ViewBuilder private func detailColumn(plan: ProjectPlan?, chatPane: String) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                // Cards this Session raised, as the aqua bar sliding in from the right (nothing when none).
                SessionNeedsYouBar(workspaceId: orchestrator.workspaceId, orchestratorId: orchestrator.id)
                // The Session's own living list first (its agent keeps it); the plan's waves below.
                SessionTodosSection(todos: orchestrator.todos, showsEmpty: orchestrator.session != nil)
                if let plan {
                    TodosSection(plan: plan)
                    PullRequestsSection(plan: plan)
                } else if orchestrator.session == nil {
                    NoPlanYet()
                }
                // The Session's PRs as GitHub has them now (open or merged, ready to merge or not); the plan's own list above is what its agent reported.
                if plan?.pullRequests.isEmpty != false {
                    WorkspacePullRequestsSection(workspaceId: orchestrator.workspaceId, orchestratorId: orchestrator.id)
                        .padding(.top, DetailColumnMetrics.sectionGap)
                }
                // Artifacts belongs to Views/Artifacts: it is only placed here.
                ArtifactsSection(orchestrator: orchestrator)
                // Real tabs often have no plan, several agents, or Workers: always list who is in the tab.
                if plan == nil || orchestrator.agents.count > 1 || !orchestrator.spawned.isEmpty {
                    AgentsWorkersPanel(orchestrator: orchestrator, chatPane: chatPane)
                }
            }
            .padding(.horizontal, DetailColumnMetrics.side)
            .padding(.bottom, 24)
            // The Session's PR section hides until it has a PR, so the read starts here, only while that section is the one shown.
            .loadsWorkspacePullRequests(orchestrator.workspaceId, active: plan?.pullRequests.isEmpty != false)
            // Sections coming and going (a plan arriving, the first Worker) settle rather than jump.
            .motion(Motion.standard, value: plan == nil)
            .motion(Motion.standard, value: orchestrator.spawned.count)
        }
        .scrollIndicators(.never)
        .background(Theme.canvas)
        .task(id: orchestrator.workspaceId) { await store.loadAttention(workspaceId: orchestrator.workspaceId) }
    }

    private var agentName: String { AgentHeader.agentTitle(orchestrator, plan: store.plan(for: orchestrator)) }

    /// Todos with a Worker pane, plus any live Worker not tied to a todo.
    private func mentionables(_ plan: ProjectPlan?) -> [Mentionable] {
        var out: [Mentionable] = []
        var seen = Set<String>()
        for t in plan?.allTodos ?? [] {
            guard let pane = t.paneId, !seen.contains(pane) else { continue }
            seen.insert(pane)
            out.append(Mentionable(id: t.id, label: t.tag ?? t.title, detail: "\(t.assignee ?? "Worker") · \(t.title)", paneId: pane))
        }
        for a in orchestrator.agents.dropFirst() where !seen.contains(a.paneId) {
            seen.insert(a.paneId)
            out.append(Mentionable(id: a.paneId, label: a.handle ?? a.kind, detail: "Co-located · \(a.topic ?? a.kind)", paneId: a.paneId))
        }
        for s in orchestrator.spawned where !seen.contains(s.paneId) {
            out.append(Mentionable(id: s.paneId, label: s.topic ?? s.kind, detail: "\(s.kind) · \(s.status.rawValue)", paneId: s.paneId))
        }
        return out
    }
}

/// The Session page's detail column, in numbers (the mock's `.det`): 20 pt at the sides, 26 pt above each section head.
enum DetailColumnMetrics {
    static let side: CGFloat = 20
    static let sectionGap: CGFloat = 26
}

// MARK: - Header

// `ProjectHeader` (title + actions, then one metadata line) lives in ProjectHeader.swift.

/// "6 of 11 todos done", the legend, and one segmented bar per wave.
/// Aqua redesign (the mock's `.waves`): the count moved into the header's status sentence and the legend is gone.
/// What is left is one thin bar per wave, filled in ink by how much of it has merged, over "Wave 2 · 2 of 3"
/// ("· merged" once it has, "· waiting" before it starts). A bar fills, and a wave completes, with `Motion.standard`.
struct WaveProgress: View {
    var plan: ProjectPlan

    var body: some View {
        let current = plan.currentWave?.n
        HStack(alignment: .top, spacing: 6) {
            ForEach(plan.waves) { wave in
                let total = wave.todos.count
                let done = wave.todos.filter { $0.status == .merged }.count
                let merged = wave.status == .merged
                VStack(alignment: .leading, spacing: 7) {
                    InkProgress(value: merged ? 1 : (total == 0 ? 0 : Double(done) / Double(total)), height: 6,
                                fill: wave.status == .failed ? Theme.destructive : Theme.ink)
                    (Text("Wave \(wave.n)").fontWeight(.semibold).foregroundStyle(Theme.textStrong)
                        + Text(" · \(Self.note(wave, done: done, total: total, current: wave.n == current))").foregroundStyle(Theme.text))
                        .font(Theme.font(12))
                        .lineLimit(1)
                        .contentTransition(.numericText())
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Wave \(wave.n), \(Self.note(wave, done: done, total: total, current: wave.n == current))")
                .motionTransition(Motion.item)
            }
        }
        .frame(maxWidth: 660, alignment: .leading)
        .motion(Motion.standard, value: plan.waves)
    }

    /// "merged", "2 of 3" (the wave in flight, or any wave with something merged), "failed", else "waiting".
    static func note(_ wave: Wave, done: Int, total: Int, current: Bool) -> String {
        switch wave.status {
        case .merged: return "merged"
        case .failed: return "failed · \(done) of \(total)"
        default: return current || done > 0 || wave.status == .running ? "\(done) of \(total)" : "waiting"
        }
    }
}

/// The Project agent's identity row above its chat.
struct AgentHeader: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var plan: ProjectPlan?
    var inVoice: Bool
    var chatPane: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // The "Project agent · Orchestrator · <harness>" identity row was removed (the page header already says it):
            // only the voice-call status and the PRD link remain, and only when there is one.
            if inVoice || plan?.prd != nil {
            HStack(spacing: 12) {
                if inVoice {
                    HStack(spacing: 6) {
                        Circle().fill(Theme.destructive).frame(width: 6, height: 6)
                        if let a = store.voiceAlignment {
                            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                                Text("\(a.topic) · \(Fmt.elapsed(since: a.startedAt, now: ctx.date))").monospacedDigit()
                            }
                        }
                    }
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    .motionTransition(.opacity)
                }
                Spacer()
                if let prd = plan?.prd {
                    Button { if let u = plan?.prdUrl.flatMap(URL.init(string:)) { NSWorkspace.shared.open(u) } } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.text").font(.system(size: 11))
                            Text("PRD · \(prd)")
                        }
                    }
                    .buttonStyle(PageCapsuleStyle(height: 26, horizontal: 11, size: 12))
                }
            }
            .padding(.bottom, 14)
            }
            if orchestrator.agents.count > 1 && !inVoice {
                // Several agents in one tab: pick whose chat to show.
                ScrollView(.horizontal) {
                    HStack(spacing: 4) {
                        ForEach(orchestrator.agents) { a in
                            let selected = a.paneId == chatPane
                            Button { withAnimation(Motion.standard) { store.chatPaneByOrchestrator[orchestrator.id] = a.paneId } } label: {
                                HStack(spacing: 6) {
                                    AgentStatusMark(status: a.status, onInk: selected)
                                    Text("@\(a.handle ?? a.kind)").font(Theme.font(12, .medium))
                                    if a.paneId == orchestrator.leadPaneId {
                                        Text("lead").font(Theme.font(11)).opacity(0.7)
                                    }
                                }
                                // The selected one is ink, like the selected tab (`.tab[aria-selected]`).
                                .foregroundStyle(selected ? Theme.onInk : Theme.text)
                                .padding(.horizontal, 11).frame(height: 26)
                                .background(Capsule().fill(selected ? Theme.ink : .clear))
                                .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .help(a.topic ?? a.name)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                    .motion(Motion.standard, value: chatPane)
                }
                .scrollIndicators(.never)
                .padding(.bottom, 12)
            }
            // Only under something: with no row above, the chat starts clean.
            if inVoice || plan?.prd != nil || orchestrator.agents.count > 1 {
                Hairline()
            }
        }
    }

    private var agentTitle: String { Self.agentTitle(orchestrator, plan: plan) }

    /// "Share links agent" from a plan title; "Project agent" without a plan (tab labels are too long to shorten).
    static func agentTitle(_ o: Orchestrator, plan: ProjectPlan?) -> String {
        guard let title = plan?.title else { return "Project agent" }
        return title.split(separator: " ").prefix(2).joined(separator: " ") + " agent"
    }

    private var harness: String {
        orchestrator.lead.map { TabAgentKind.displayName($0.kind) } ?? "agent"
    }

    private var dotColor: Color {
        switch orchestrator.status {
        case .working: return Theme.accent
        case .blocked: return Theme.warning
        default: return Theme.textFaint
        }
    }
}

/// Voice mode in a Project tab: question progress, the stage, and the compact alignment list.
struct ProjectVoiceColumn: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        VStack(spacing: 0) {
            QuestionProgress(alignment: store.voiceAlignment, pipWidth: 52)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 16)
            VoiceStage(askingLabel: "AGENT ASKED", compact: true,
                       below: AnyView(AlignmentList(alignment: store.voiceAlignment, compact: true)))
        }
    }
}

struct NoPlanYet: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Todos")
            Text("No plan yet. The Project agent reports its waves and todos with the report_plan tool once it has sliced the PRD.")
                .font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                .padding(.vertical, 12)
        }
        .padding(.top, DetailColumnMetrics.sectionGap)
    }
}

/// An agent's or Worker's status as a small mark (the mock's `.dot`): a spinner while it works, the aqua dot with an
/// ink ring when it waits on the user, a check when done, a dim dot otherwise. `onInk` draws it on an ink fill
/// (the selected agent chip).
struct AgentStatusMark: View {
    var status: AgentStatus
    var onInk = false
    var body: some View {
        let ink = onInk ? Theme.onInk : Theme.ink
        ZStack {
            Group {
                switch status {
                case .working: Spinner(size: 10, color: onInk ? Theme.onInk : Theme.text)
                case .blocked:
                    Circle().fill(Theme.field).frame(width: 7, height: 7)
                        .overlay(Circle().strokeBorder(ink, lineWidth: 1.5).frame(width: 10, height: 10))
                case .done: Image(systemName: "checkmark").font(.system(size: 8, weight: .bold)).foregroundStyle(ink)
                case .dead: Image(systemName: "bolt.slash").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.warning)
                default: Circle().fill(onInk ? Theme.onInk.opacity(0.5) : Theme.iconFaint).frame(width: 7, height: 7)
                }
            }
            .motionTransition(.opacity)
            .id(status)
        }
        .frame(width: 10, height: 10)
        .motion(Motion.standard, value: status)
    }
}

/// Everyone in the tab: its agents (Lead first, then Co-located; tap to chat) and its Workers (tap for transcripts).
struct AgentsWorkersPanel: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var chatPane: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            DetailHead(title: "Agents", note: "\(orchestrator.agents.count) in this herdr tab")
                .padding(.top, DetailColumnMetrics.sectionGap)
            ForEach(orchestrator.agents) { a in
                Button { store.chatPaneByOrchestrator[orchestrator.id] = a.paneId } label: {
                    row(status: a.status, title: a.topic?.isEmpty == false ? a.topic! : a.name,
                        detail: "@\(a.handle ?? a.kind) · \(a.kind) · \(a.paneId == orchestrator.leadPaneId ? "Lead" : "Co-located")",
                        meta: a.paneId == chatPane ? "In chat" : Fmt.ago(a.lastActivityAt))
                }
                .buttonStyle(DetailRowButtonStyle())
                .contextMenu { OpenInSideChatMenuItem(paneId: a.paneId) }
                .motionTransition(Motion.item)
            }

            DetailHead(title: "Workers", note: "\(orchestrator.spawned.count)") {
                if !orchestrator.spawned.isEmpty {
                    Button("Transcripts") { store.subagentsFor = orchestrator.id }
                        .buttonStyle(PageCapsuleStyle(height: 22, horizontal: 9, size: 11.5))
                }
            }
            .padding(.top, DetailColumnMetrics.sectionGap)
            if orchestrator.spawned.isEmpty {
                Text("No Workers. A Project agent's Workers show up here once it spawns them.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 12)
                    .motionTransition(.opacity)
            }
            ForEach(orchestrator.spawned) { w in
                Button { store.subagentsFor = orchestrator.id } label: {
                    row(status: w.status, title: w.topic ?? w.paneId, detail: "\(w.kind) · \(w.role ?? "worker")", meta: w.status.rawValue)
                }
                .buttonStyle(DetailRowButtonStyle())
                .contextMenu {
                    Button("Show transcript") { store.subagentsFor = orchestrator.id }
                    OpenInSideChatMenuItem(paneId: w.paneId)
                }
                .motionTransition(Motion.item)
            }
        }
        .motion(Motion.standard, value: orchestrator.agents.map(\.paneId))
        .motion(Motion.standard, value: orchestrator.spawned.map(\.paneId))
    }

    private func row(status: AgentStatus, title: String, detail: String, meta: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            AgentStatusMark(status: status).padding(.top, 4)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1).help(title)
                Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            Text(meta).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).fixedSize()
                .contentTransition(.opacity)
        }
        .padding(.vertical, 8)
        .contentShape(Rectangle())
    }
}

/// A detail-column row that is a button: the row nudges right on hover (the mocks' `translate` on hover) and dims
/// while pressed, through `Motion.quick`.
struct DetailRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .offset(x: hovering ? 3 : 0)
                .opacity(configuration.isPressed ? 0.6 : 1)
                .motion(Motion.quick, value: hovering)
                .motion(Motion.quick, value: configuration.isPressed)
        }
    }
}
