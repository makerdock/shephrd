import SwiftUI

/// Tab 01: chat with the Workspace agent, a headless Claude Code session the server runs for this Workspace (pane
/// `agent:<id>`; the first message starts it). Right column: "Needs you" on top, then the collapsible Projects list.
struct WorkspaceAgentView: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    /// The right column's width and visibility (`layout.workspace.*`); the chat takes the rest.
    private var detailPrefs = DetailColumnPrefs("workspace")

    init(workspace: Workspace) { self.workspace = workspace }

    var body: some View {
        let pane = AppStore.agentPane(workspace.id)
        let inVoice = store.voice?.orchestratorId == pane
        let column = detailPrefs.column
        GeometryReader { geo in
            ChatDetailSplit(column: column, total: geo.size.width) {
                VStack(alignment: .leading, spacing: 0) {
                    WorkspaceHeader(workspace: workspace, inVoice: inVoice, detail: column, total: geo.size.width)
                    if inVoice {
                        WorkspaceVoiceView(workspace: workspace)
                    } else {
                        ChatView(
                            paneId: pane,
                            orchestrator: nil,
                            placeholder: "Ask for anything in \(workspace.displayName)…",
                            hint: "@ a session to point the agent at it",
                            mentionables: store.projects(in: workspace).map {
                                Mentionable(id: $0.id, label: $0.displayName, detail: ProjectSummary.subtitle($0, plan: store.plan(for: $0), prompt: store.prompts[$0.leadPaneId]), paneId: pane)
                            }
                        )
                    }
                }
            } detail: {
                if inVoice {
                    AlignmentPanel(alignment: store.voiceAlignment)
                } else {
                    WorkspaceRightColumn(workspace: workspace)
                }
            }
            // "K need you" in the header scrolls to Needs you: open the column first when it is hidden.
            .onChange(of: store.focusNeedsYou) {
                if !column.isShown(total: geo.size.width) { column.toggle(total: geo.size.width) }
            }
            // A notification click on this Workspace's card: the same, also when the click is what put the tab on screen.
            .onChange(of: store.needsYouFocus?.token, initial: true) {
                guard store.needsYouFocus?.workspaceId == workspace.id, !inVoice else { return }
                if !column.isShown(total: geo.size.width) { column.toggle(total: geo.size.width) }
            }
        }
    }
}

/// "capacitr-app  Workspace agent   [Playbook] [Standup] [Requests]" and "N sessions · M working · K need you · <agent status>".
struct WorkspaceHeader: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var inVoice: Bool
    /// The right column's show/hide toggle (nil: no toggle, e.g. off-screen renders).
    var detail: DetailColumn? = nil
    var total: CGFloat = 0
    @State private var showRequests = false
    /// The Standup popover is open: follows `AppStore.standupFor`, so ⌘K and the sidebar can open it too.
    @State private var showStandup = false

    var body: some View {
        let sessions = store.projects(in: workspace)
        let working = sessions.filter { $0.status == .working || $0.spawned.contains { $0.status == .working } }.count
        let needs = store.attentionCount(workspace.id)
        let agent = store.agentState(workspace.id)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                WorkspaceLogoView(workspace: workspace, size: 28)
                Text(workspace.displayName).font(Theme.font(23, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Pill(text: "Workspace agent", fill: Theme.ink3, color: Theme.textStrong, size: 12.5)
                Spacer()
                // The Workspace agent's MCP servers and skills (`AgentToolsChip.swift`).
                AgentToolsChip(paneId: AgentToolsChip.workspaceAgentPane(workspace.id))
                Button { store.showPlaybook = true } label: { Label("Playbook", systemImage: "book.closed") }
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12.5, horizontal: 10, vertical: 5))
                    .help("How this Workspace agent works (⇧⌘P)")
                Button { store.standupFor = store.standupFor == workspace.id ? nil : workspace.id } label: { Label("Standup", systemImage: "text.badge.checkmark") }
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12.5, horizontal: 10, vertical: 5))
                    .help("This Workspace's standup: done, doing, needs you, next")
                    .popover(isPresented: $showStandup, arrowEdge: .bottom) { WorkspaceStandupPopover(workspace: workspace) }
                    .onChange(of: store.standupFor, initial: true) { showStandup = store.standupFor == workspace.id }
                    .onChange(of: showStandup) {
                        // Closed by a click outside or Esc: clear it, and give the composer its focus back.
                        guard !showStandup, store.standupFor == workspace.id else { return }
                        store.standupFor = nil
                        store.requestComposerFocus(force: true)
                    }
                Button { showRequests.toggle() } label: { Label("Requests", systemImage: "list.bullet.rectangle") }
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12.5, horizontal: 10, vertical: 5))
                    .popover(isPresented: $showRequests, arrowEdge: .bottom) { RequestsPopover(workspace: workspace) }
                    .onChange(of: showRequests) { if !showRequests { store.requestComposerFocus(force: true) } }
                if let detail { DetailToggleButton(column: detail, total: total) }
            }
            HStack(spacing: 0) {
                Text(inVoice ? "In a voice call · " : "")
                Text("\(Fmt.plural(sessions.count, "session")) · \(working) working · ")
                Button { store.focusNeedsYou += 1 } label: {
                    Text("\(needs) need\(needs == 1 ? "s" : "") you").foregroundStyle(needs > 0 ? Theme.warning : Theme.text)
                }
                .buttonStyle(.plain)
                .help("Show Needs you")
                Text(" · ")
                AgentStatusLabel(state: agent)
            }
            .font(Theme.font(14)).foregroundStyle(Theme.text)
        }
        .padding(.horizontal, 40)
        .padding(.top, 28)
        .padding(.bottom, 12)
    }
}

/// The headless agent's status in words, with a dot or spinner.
struct AgentStatusLabel: View {
    var state: WorkspaceAgentState

    var body: some View {
        HStack(spacing: 6) {
            switch state.status {
            case .working, .starting: Spinner(size: 10)
            case .waiting: Circle().fill(Theme.warning).frame(width: 6, height: 6)
            case .error: Circle().fill(Theme.destructive).frame(width: 6, height: 6)
            case .idle: Circle().fill(Theme.ok).frame(width: 6, height: 6)
            default: Circle().strokeBorder(Theme.textFaint, lineWidth: 1).frame(width: 6, height: 6)
            }
            Text(text)
        }
    }

    private var text: String {
        let queued = (state.queued ?? 0) > 0 ? " · \(state.queued!) queued" : ""
        switch state.status {
        case .off: return "agent asleep"
        case .starting: return "agent starting…"
        case .idle: return "agent idle" + queued
        case .working: return "agent working" + queued
        case .waiting: return "agent waiting on you"
        case .error: return "agent error"
        case .unknown: return "agent"
        }
    }
}

/// Needs you on top, then the Projects list (collapsible), Scheduled, and Closed. The header's "K need you" scrolls
/// back here.
struct WorkspaceRightColumn: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @AppStorage("projectsCollapsed") private var projectsCollapsed = false

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    NeedsYouView(workspace: workspace).id("needs-you")
                    // Projects, Sessions and closed ones as one nested todo list, Archived below (TodoListView.swift).
                    TodoList(workspace: workspace, collapsed: $projectsCollapsed)
                    ScheduledList(workspace: workspace)
                }
                .padding(.horizontal, 16)
                .padding(.top, 24)
                .padding(.bottom, 24)
            }
            .scrollIndicators(.never)
            .onChange(of: store.focusNeedsYou) { withAnimation { proxy.scrollTo("needs-you", anchor: .top) } }
            .onChange(of: store.needsYouFocus?.token, initial: true) {
                guard store.needsYouFocus?.workspaceId == workspace.id else { return }
                withAnimation { proxy.scrollTo("needs-you", anchor: .top) }
            }
        }
        .task(id: workspace.id) { await store.loadAttention(workspaceId: workspace.id) }
    }
}

/// Voice mode inside the Workspace agent tab.
struct WorkspaceVoiceView: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let a = store.voiceAlignment
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Circle().fill(Theme.destructive).frame(width: 8, height: 8)
                Text(a?.topic ?? store.voice?.topic ?? "").font(Theme.font(14.5, .semibold)).foregroundStyle(Theme.textStrong)
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text("Workspace agent · \(a.map { Fmt.elapsed(since: $0.startedAt, now: ctx.date) } ?? "00:00")")
                        .font(Theme.font(13)).foregroundStyle(Theme.text).monospacedDigit()
                }
                Spacer()
                QuestionProgress(alignment: a)
            }
            .padding(.vertical, 16)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
            .padding(.horizontal, 40)
            .padding(.top, 14)

            VoiceStage(askingLabel: "WORKSPACE AGENT IS ASKING")
        }
    }
}

/// The subtitle and fraction of a Project row.
enum ProjectSummary {
    /// The phase as a subtitle prefix, when it isn't idle: "Working…", "Handed off · waiting for its next turn",
    /// "Ready for review · #2477". `needs-you` keeps the status-based "Needs you · …" text.
    static func phaseText(_ o: Orchestrator, pr: Int?) -> String? {
        switch o.phase {
        case .working?: return "Working…"
        case .handedOff?: return "Handed off · waiting for its next turn"
        case .readyForReview?: return "Ready for review" + (pr.map { " · #\($0)" } ?? "")
        default: return nil
        }
    }

    static func subtitle(_ o: Orchestrator, plan: ProjectPlan?, prompt: PanePrompt?, running: Int? = nil, pr: Int? = nil) -> String {
        if let phase = phaseText(o, pr: pr) {
            guard o.phase == .working else { return phase }
            // Working…: keep where it is in its plan.
            if let plan, let wave = plan.currentWave { return "\(phase) · Wave \(wave.n) of \(plan.waves.count)" }
            return phase
        }
        switch ProjectMark.of(o, plan: plan) {
        case .handedOff: return "Handed off · waiting for its next turn"
        case .review: return "Ready for review" + (pr.map { " · #\($0)" } ?? "")
        case .needsYou:
            let why = o.verdict?.fact ?? prompt?.parsed?.question ?? "waiting on you"
            return "Needs you · \(why)"
        case .draft:
            return plan?.totalCount == 0 ? "Draft · PRD not sliced yet" : "Draft"
        case .done:
            return plan?.finalPr?.state == .merged ? "Done · final PR merged" : "Done"
        case .running:
            let agents = running ?? ((o.status == .working ? 1 : 0) + o.spawned.filter { $0.status == .working }.count)
            if let plan, let wave = plan.currentWave {
                return "Wave \(wave.n) of \(plan.waves.count) · \(Fmt.plural(agents, "agent")) running"
            }
            return "\(Fmt.plural(agents, "agent")) running"
        case .idle:
            if let plan, let wave = plan.currentWave { return "Wave \(wave.n) of \(plan.waves.count) · idle" }
            return o.lead?.topic ?? "Idle"
        }
    }

    static func fraction(_ plan: ProjectPlan?) -> String {
        guard let plan else { return "" }
        if plan.status == .draft || plan.totalCount == 0 { return "Draft" }
        return "\(plan.doneCount)/\(plan.totalCount)"
    }
}

// Superseded by `TodoList` (TodoListView.swift); no longer shown. Kept until the old rows are removed on purpose.
/// "Projects · Each has its own agent", collapsible. Sessions carry their branch.
struct ProjectsList: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @Binding var collapsed: Bool

    var body: some View {
        let projects = store.projects(in: workspace)
        VStack(alignment: .leading, spacing: 0) {
            Button { collapsed.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down").font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.textFaint).frame(width: 10)
                    Text("Projects").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(projects.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                    Spacer()
                    Text("Each has its own agent").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.bottom, 12)
            if !collapsed {
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
                ForEach(projects) { o in
                    ProjectRow(orchestrator: o)
                    Rectangle().fill(Theme.lineFaint).frame(height: 1)
                }
                if projects.isEmpty {
                    Text("No sessions yet. Ask the Workspace agent for something and it starts one.")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 16)
                }
            }
        }
    }
}

struct ProjectRow: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator

    var body: some View {
        let plan = store.plan(for: orchestrator)
        Button { store.jump(to: orchestrator.id) } label: {
            HStack(spacing: 12) {
                StatusDot(mark: .of(orchestrator, plan: plan)).frame(width: 8)
                VStack(alignment: .leading, spacing: 3) {
                    Text(plan?.title ?? orchestrator.displayName).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    HStack(spacing: 6) {
                        if let branch = orchestrator.session?.branch {
                            BranchBadge(branch: branch, size: 10.5).frame(maxWidth: 130, alignment: .leading).fixedSize(horizontal: false, vertical: true).layoutPriority(1)
                        }
                        Text(ProjectSummary.subtitle(orchestrator, plan: plan, prompt: store.prompts[orchestrator.leadPaneId], pr: store.reviewPR(for: orchestrator)))
                            .font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                Text(ProjectSummary.fraction(plan)).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                Image(systemName: "bubble.left").font(.system(size: 12)).foregroundStyle(Theme.icon).padding(.leading, 6)
            }
            .padding(.vertical, 10)
            .padding(.horizontal, 2)
        }
        .buttonStyle(RowButtonStyle())
    }
}

// Superseded by `TodoList`: closed ones are done items of the list, archived ones sit in its Archived section.
/// "Closed · Reopen any": Projects and Sessions that were closed (by you, the Workspace agent, or automatically once
/// their PR merged to main). Reopen starts the same conversation again in a new tab at the same folder. Collapsed by
/// default; hidden when there are none.
struct ClosedSessionsList: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    @AppStorage("closedSessionsExpanded") private var expanded = false
    @State private var reopening: Set<String> = []
    @State private var error: String?

    var body: some View {
        let closed = workspace.closedSessions
        if !closed.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { expanded.toggle() } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Theme.textFaint).frame(width: 10)
                        Text("Closed").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                        Text("\(closed.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                        Spacer()
                        Text("Reopen any").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.bottom, 12)
                if expanded {
                    Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    ForEach(closed) { c in
                        row(c)
                        Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    }
                    if let error {
                        Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive).padding(.top, 8)
                    }
                }
            }
        }
    }

    private func subtitle(_ c: ClosedSession) -> String {
        let when = Fmt.ago(c.closedAt)
        var parts = [c.auto ? "Auto-closed \(when)" : "Closed \(when)", c.reason]
        if c.worktreeKept { parts.append("worktree kept") }
        return parts.joined(separator: " · ")
    }

    private func row(_ c: ClosedSession) -> some View {
        HStack(spacing: 12) {
            Image(systemName: c.auto ? "checkmark.circle" : "archivebox").font(.system(size: 11)).foregroundStyle(Theme.textFaint).frame(width: 12)
            VStack(alignment: .leading, spacing: 3) {
                Text(c.name).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: 6) {
                    if let branch = c.branch {
                        BranchBadge(branch: branch, size: 10.5).frame(maxWidth: 130, alignment: .leading).fixedSize(horizontal: false, vertical: true).layoutPriority(1)
                    }
                    Text(subtitle(c)).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            Button {
                reopening.insert(c.id)
                error = nil
                Task {
                    do { try await store.api.reopenClosed(id: c.id) } catch { self.error = "Couldn't reopen \(c.name): \(error.localizedDescription)" }
                    reopening.remove(c.id)
                }
            } label: {
                Text(reopening.contains(c.id) ? "Reopening…" : "Reopen").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(RoundedRectangle(cornerRadius: 7).fill(Theme.raised))
            }
            .buttonStyle(.plain)
            .disabled(reopening.contains(c.id))
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 2)
    }
}
