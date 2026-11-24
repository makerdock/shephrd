import AppKit
import SwiftUI

/// Tab 02: one Project. Header and wave progress on top; chat (or voice mode) with the Project agent on the left;
/// Todos by wave, Pull requests and the root-branch → main footer on the right.
struct ProjectView: View {
    @Environment(AppStore.self) private var store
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
        VStack(alignment: .leading, spacing: 0) {
            ProjectHeader(orchestrator: orchestrator, plan: plan, detail: column, total: geo.size.width)
            if let plan, plan.totalCount > 0 {
                WaveProgress(plan: plan)
                    .padding(.horizontal, 32)
                    .padding(.top, 22)
            }
            // Chat first: it takes what the detail column (default ~28% of the width, 360–420 pt, draggable) leaves.
            ChatDetailSplit(column: column, total: geo.size.width, dividerTopInset: 4) {
                VStack(spacing: 0) {
                    AgentHeader(orchestrator: orchestrator, plan: plan, inVoice: inVoice, chatPane: chatPane)
                        // Without the detail column beside it, keep the window's 32 pt margin on the right too.
                        .padding(.trailing, column.isShown(total: geo.size.width) && !ChatDetailLayout.isNarrow(total: geo.size.width) ? 0 : 32)
                    if inVoice {
                        ProjectVoiceColumn()
                    } else {
                        ChatView(
                            paneId: chatPane,
                            orchestrator: orchestrator,
                            placeholder: chatPane == orchestrator.leadPaneId ? "Message the \(agentName)…"
                                : "Message @\(orchestrator.agents.first { $0.paneId == chatPane }?.handle ?? "agent")…",
                            hint: plan?.allTodos.contains(where: { $0.paneId != nil }) == true
                                ? "@ a todo to talk to the subagent working on it"
                                : "@ an agent or Worker in this tab to talk to it",
                            mentionables: mentionables(plan),
                            maxWidth: .infinity,
                            horizontalPadding: 0,
                            // The scroller sits in the gutter beside the divider, not over the cards.
                            scrollGutter: 32,
                            onMic: { store.startVoice(orchestratorId: orchestrator.id, topic: "What should we align on for \(plan?.title ?? orchestrator.displayName)?") }
                        )
                    }
                }
                .padding(.leading, 32)
            } detail: {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        if let plan {
                            TodosSection(plan: plan)
                            PullRequestsSection(plan: plan)
                        } else {
                            NoPlanYet()
                        }
                        ArtifactsSection(orchestrator: orchestrator)
                        // Real tabs often have no plan, several agents, or Workers: always list who is in the tab.
                        if plan == nil || orchestrator.agents.count > 1 || !orchestrator.spawned.isEmpty {
                            AgentsWorkersPanel(orchestrator: orchestrator, chatPane: chatPane)
                                .padding(.top, plan == nil ? 32 : 44)
                        }
                    }
                    .padding(.horizontal, 24)
                    .padding(.bottom, 24)
                }
                .scrollIndicators(.never)
            }
            .padding(.top, 22)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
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

// MARK: - Header

struct ProjectHeader: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var plan: ProjectPlan?
    /// The detail column's show/hide toggle (nil: no toggle).
    var detail: DetailColumn? = nil
    var total: CGFloat = 0

    var body: some View {
        let running = store.runningAgents(in: orchestrator)
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    Text(plan?.title ?? orchestrator.displayName).font(Theme.font(23, .semibold)).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.tail)
                        .help(orchestrator.name)
                    statusPill
                    if let box = orchestrator.session?.cloud?.box {
                        Pill(text: "☁︎ cloud", fill: .clear, color: Theme.text, size: 11.5).fixedSize().help("Runs in cloud box \(box); its work is delivered as a pushed branch and PR")
                    }
                    if let branch = orchestrator.session?.branch { BranchBadge(branch: branch, size: 12).fixedSize().help(orchestrator.session?.cloud != nil ? "Session branch (in its cloud box)" : "Session worktree: \(orchestrator.session?.path ?? "")") }
                    if let tag = orchestrator.labelTag, tag.lowercased() != statusWord { Pill(text: tag, fill: .clear, color: Theme.text, size: 11.5, dashed: true).fixedSize() }
                }
                HStack(spacing: 18) {
                    if let phase = ProjectSummary.phaseText(orchestrator, pr: store.reviewPR(for: orchestrator)) {
                        Text(phase).foregroundStyle(orchestrator.phase == .needsYou ? Theme.warning : Theme.textStrong)
                    }
                    if let branch = plan?.branch {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.branch").font(.system(size: 11)).foregroundStyle(Theme.icon)
                            Text(branch).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    if let plan, let wave = plan.currentWave { Text("Wave \(wave.n) of \(plan.waves.count)") }
                    Text("\(Fmt.plural(running, "agent")) running")
                    if let started = plan?.startedAt { Text("Started \(Fmt.ago(started))") }
                    if let plan, !plan.pullRequests.isEmpty {
                        Text("\(plan.pullRequests.filter { $0.state == .merged || $0.detail?.hasPrefix("Merged") == true }.count) of \(plan.pullRequests.count) PRs merged")
                    }
                }
                .font(Theme.font(13.5)).foregroundStyle(Theme.text)
            }
            Spacer()
            HStack(spacing: 8) {
                Button { store.subagentsFor = orchestrator.id } label: {
                    Label("Subagents", systemImage: "slider.horizontal.3")
                }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text))
                Button { store.focus(paneId: orchestrator.leadPaneId) } label: {
                    Label("Open in herdr", systemImage: "arrow.up.forward.square")
                }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.textStrong))
                if let detail { DetailToggleButton(column: detail, total: total) }
            }
        }
        .padding(.horizontal, 32)
        .padding(.top, 28)
    }

    /// The status pill's word, so a label tag that only repeats it ("[idle]") isn't shown twice.
    private var statusWord: String {
        switch ProjectMark.of(orchestrator, plan: plan) {
        case .running: return "running"
        case .needsYou: return "needs you"
        case .done: return "done"
        case .draft: return "draft"
        case .idle: return "idle"
        case .handedOff: return "handed off"
        case .review: return "ready for review"
        }
    }

    @ViewBuilder private var statusPill: some View {
        switch ProjectMark.of(orchestrator, plan: plan) {
        case .running: Pill(text: "Running", fill: Theme.ink3, size: 11.5) { Spinner(size: 9) }
        case .needsYou: Pill(text: "Needs you", fill: Theme.warning.opacity(0.15), color: Theme.warning, size: 11.5)
        case .done: Pill(text: "Done", fill: Theme.ok.opacity(0.14), color: Theme.ok, size: 11.5)
        case .draft: Pill(text: "Draft", fill: .clear, color: Theme.text, size: 11.5, dashed: true)
        case .idle: Pill(text: "Idle", fill: Theme.ink3, color: Theme.text, size: 11.5)
        case .handedOff: Pill(text: "Handed off", fill: Theme.accent.opacity(0.13), color: Theme.accent, size: 11.5)
        case .review: Pill(text: "Ready for review", fill: Theme.ok.opacity(0.14), color: Theme.ok, size: 11.5)
        }
    }
}

/// "6 of 11 todos done", the legend, and one segmented bar per wave.
struct WaveProgress: View {
    var plan: ProjectPlan

    var body: some View {
        let current = plan.currentWave?.n
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .lastTextBaseline) {
                Text("\(plan.doneCount) of \(plan.totalCount)").font(Theme.font(27, .semibold)).foregroundStyle(Theme.textStrong)
                Text("todos done").font(Theme.font(15)).foregroundStyle(Theme.text)
                Spacer()
                legend(Theme.textStrong, "\(plan.doneCount) done")
                legend(Theme.accent, "\(plan.runningCount) running")
                legend(Theme.textFaint, "\(plan.queuedCount) queued")
            }
            HStack(alignment: .top, spacing: 14) {
                ForEach(plan.waves) { wave in
                    VStack(alignment: .leading, spacing: 9) {
                        Pips(colors: wave.todos.map(color), height: 6, spacing: 4)
                        HStack {
                            Text(wave.n == current ? "Wave \(wave.n) · now" : "Wave \(wave.n)")
                                .foregroundStyle(wave.n == current ? Theme.textStrong : Theme.text)
                                .fontWeight(wave.n == current ? .medium : .regular)
                            Spacer()
                            Text("\(wave.todos.filter { $0.status == .merged }.count) of \(wave.todos.count)")
                                .foregroundStyle(wave.n == current ? Theme.textStrong : Theme.text)
                        }
                        .font(Theme.font(12.5))
                    }
                    .frame(maxWidth: .infinity)
                    .layoutPriority(Double(max(wave.todos.count, 1)))
                    .frame(minWidth: CGFloat(max(wave.todos.count, 1)) * 40)
                }
            }
        }
    }

    private func legend(_ color: Color, _ text: String) -> some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text)
        }
        .padding(.leading, 12)
    }

    private func color(_ t: Todo) -> Color {
        switch t.status {
        case .merged: return Theme.textStrong
        case .running, .review: return Theme.accent
        case .blocked: return Theme.warning
        case .failed: return Theme.destructive
        default: return Theme.ink4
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
                }
                Spacer()
                if let prd = plan?.prd {
                    Button { if let u = plan?.prdUrl.flatMap(URL.init(string:)) { NSWorkspace.shared.open(u) } } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.text").font(.system(size: 11))
                            Text("PRD · \(prd)")
                        }
                    }
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12, horizontal: 10, vertical: 5))
                }
            }
            .padding(.bottom, 14)
            }
            if orchestrator.agents.count > 1 && !inVoice {
                // Several agents in one tab: pick whose chat to show.
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        ForEach(orchestrator.agents) { a in
                            Button { store.chatPaneByOrchestrator[orchestrator.id] = a.paneId } label: {
                                HStack(spacing: 6) {
                                    AgentStatusMark(status: a.status)
                                    Text("@\(a.handle ?? a.kind)").font(Theme.font(12, .medium))
                                    if a.paneId == orchestrator.leadPaneId { Text("lead").font(Theme.font(11)).foregroundStyle(Theme.textFaint) }
                                }
                                .foregroundStyle(a.paneId == chatPane ? Theme.textStrong : Theme.text)
                                .padding(.horizontal, 9).padding(.vertical, 4)
                                .background(Capsule().fill(a.paneId == chatPane ? Theme.ink4 : Theme.ink1))
                            }
                            .buttonStyle(.plain)
                            .help(a.topic ?? a.name)
                        }
                    }
                }
                .scrollIndicators(.never)
                .padding(.bottom, 12)
            }
            // Only under something: with no row above, the chat starts clean.
            if inVoice || plan?.prd != nil || orchestrator.agents.count > 1 {
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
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
        switch orchestrator.lead?.kind {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "opencode": return "OpenCode"
        case let k?: return k.capitalized
        case nil: return "agent"
        }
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
        VStack(alignment: .leading, spacing: 8) {
            Text("Todos").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
            Text("No plan yet. The Project agent reports its waves and todos with the report_plan tool once it has sliced the PRD.")
                .font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
        }
        .padding(.top, 4)
    }
}

struct AgentStatusMark: View {
    var status: AgentStatus
    var body: some View {
        switch status {
        case .working: Spinner(size: 10)
        case .blocked: Circle().fill(Theme.warning).frame(width: 6, height: 6).frame(width: 10)
        case .done: Image(systemName: "checkmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.text).frame(width: 10)
        default: Circle().fill(Theme.textFaint).frame(width: 6, height: 6).frame(width: 10)
        }
    }
}

/// Everyone in the tab: its agents (Lead first, then Co-located; tap to chat) and its Workers (tap for transcripts).
struct AgentsWorkersPanel: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var chatPane: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Agents").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(orchestrator.agents.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
                Text("In this herdr tab").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            .padding(.bottom, 14)
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
            ForEach(orchestrator.agents) { a in
                Button { store.chatPaneByOrchestrator[orchestrator.id] = a.paneId } label: {
                    row(status: a.status, title: a.topic?.isEmpty == false ? a.topic! : a.name,
                        detail: "@\(a.handle ?? a.kind) · \(a.kind) · \(a.paneId == orchestrator.leadPaneId ? "Lead" : "Co-located")",
                        meta: a.paneId == chatPane ? "In chat" : Fmt.ago(a.lastActivityAt))
                }
                .buttonStyle(.plain)
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
            }

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Workers").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(orchestrator.spawned.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
                if !orchestrator.spawned.isEmpty {
                    Button("Transcripts") { store.subagentsFor = orchestrator.id }
                        .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12, horizontal: 10, vertical: 4))
                }
            }
            .padding(.top, 32)
            .padding(.bottom, 14)
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
            if orchestrator.spawned.isEmpty {
                Text("No Workers. A Project agent's Workers show up here once it spawns them.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 12)
            }
            ForEach(orchestrator.spawned) { w in
                Button { store.subagentsFor = orchestrator.id } label: {
                    row(status: w.status, title: w.topic ?? w.paneId, detail: "\(w.kind) · \(w.role ?? "worker")", meta: w.status.rawValue)
                }
                .buttonStyle(.plain)
                Rectangle().fill(Theme.lineFaint).frame(height: 1)
            }
        }
    }

    private func row(status: AgentStatus, title: String, detail: String, meta: String) -> some View {
        HStack(spacing: 12) {
            AgentStatusMark(status: status).frame(width: 14)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1).help(title)
                Text(detail).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            Text(meta).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1).fixedSize()
        }
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}
