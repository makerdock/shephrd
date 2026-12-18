import SwiftUI

/// Tab 01: chat with the Workspace agent, a headless Claude Code session the server runs for this Workspace (pane
/// `agent:<id>`; the first message starts it). Right column: "Needs you" on top, then the collapsible Projects list.
///
/// #177: the right column is now the floating Needs-you bar (`NeedsYouDock`, Views/Shell/NeedsYouDock.swift): Needs
/// you and Artifacts, no Projects list (Sessions stay reachable from the tab strip and ⌘K; closed and archived ones from
/// the sidebar's "Closed & archived", `ClosedSessionsSection`). The column keeps only Needs you and Artifacts; Automations,
/// Prod watch, Standup, Requests and the Playbook are in the side drawer the header chip opens. Expanded it is an inset
/// panel the chat reflows beside; collapsed (⌥⌘N, `LayoutPrefs.needsYouCollapsed`) a pill with the count at the chat's
/// top-trailing corner. In voice mode the column is the alignment panel, in the old `ChatDetailSplit`.
struct WorkspaceAgentView: View {
    @Environment(AppStore.self) private var store
    /// Optional: an off-screen render without the window's prefs shows the bar expanded.
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    var workspace: Workspace

    /// The right column's width and visibility (`layout.workspace.*`); the chat takes the rest.
    private var detailPrefs = DetailColumnPrefs("workspace")
    /// Measured height of the composer's whole bottom section; the floating Needs-you panel stops above it.
    @State private var composerClearance: CGFloat = 96
    /// The side drawer (WorkspaceDrawer.swift): Automations, Prod watch, Standup, Requests, Playbook. The header's chip opens it.
    @State private var drawerOpen = false
    @State private var reverting = false
    /// One Prod watch read for the chip (its mode) and the drawer's section.
    @State private var prodWatch = ProdWatchModel()
    @AppStorage(DrawerSection.storageKey) private var drawerSections = DrawerSection.defaultOpen

    init(workspace: Workspace) { self.workspace = workspace }

    /// "Revert to previous": the earlier good orchestrator config comes back (`POST /api/orchestrator/revert`). Never automatic.
    private func revertConfig() {
        reverting = true
        Task {
            defer { reverting = false }
            do { _ = try await store.api.send(OrchestratorHarnessStatus.self, "POST", "orchestrator/revert") }
            catch { store.toast = "Revert: \(error.localizedDescription)" }
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("workspacePage")
        let pane = AppStore.agentPane(workspace.id)
        let inVoice = store.voice?.orchestratorId == pane
        let column = detailPrefs.column
        let collapsed = layout?.needsYouCollapsed ?? false
        GeometryReader { geo in
            if inVoice {
                // Voice: the alignment panel beside the call, with its own show/hide (the header toggle).
                ChatDetailSplit(column: column, total: geo.size.width) {
                    VStack(alignment: .leading, spacing: 0) {
                        WorkspaceHeader(workspace: workspace, inVoice: true, detail: column, total: geo.size.width)
                        WorkspaceVoiceView(workspace: workspace)
                    }
                } detail: {
                    AlignmentPanel(alignment: store.voiceAlignment)
                }
            } else {
                NeedsYouDock(collapsed: collapsed, total: geo.size.width, height: geo.size.height, bottomClearance: composerClearance) {
                    VStack(alignment: .leading, spacing: 0) {
                        // No column toggle in the header: the bar's own collapse button and pill replace it.
                        WorkspaceHeader(workspace: workspace, inVoice: false, drawerOpen: $drawerOpen, prodWatch: prodWatch)
                        if let agent = store.workspaceAgents[workspace.id] {
                            WorkspaceAgentConfigStrip(state: agent, reverting: reverting, onRevert: revertConfig)
                                .padding(.horizontal, 24)
                                .padding(.top, 10)
                        }
                        ChatView(
                            paneId: pane,
                            orchestrator: nil,
                            placeholder: "Ask for anything in \(workspace.displayName)…",
                            // The hint under the composer ("@ a session to point the agent at it") was removed in the
                            // Aqua redesign at the user's request; @-mentions themselves still work.
                            hint: "",
                            mentionables: store.projects(in: workspace).map {
                                Mentionable(id: $0.id, label: $0.displayName, detail: ProjectSummary.subtitle($0, plan: store.plan(for: $0), prompt: store.prompts[$0.leadPaneId]), paneId: pane)
                            },
                            composerClearance: $composerClearance
                        )
                        .overlay(alignment: .topTrailing) {
                            if collapsed {
                                WorkspaceNeedsYouPill(workspaceId: workspace.id)
                                    .padding(.top, 6)
                                    .padding(.trailing, 16)
                                    .motionTransition(Motion.overlay)
                            }
                        }
                    }
                } panel: {
                    WorkspaceRightColumn(workspace: workspace)
                }
            }
        }
        .modifier(WorkspaceDrawerHost(open: $drawerOpen, workspace: workspace, prodWatch: prodWatch))
        .task(id: workspace.id) { await prodWatch.load(store) }
        // The sidebar's "Standup" (and ⌘K) open that section of the drawer.
        .onChange(of: store.standupFor, initial: true) {
            guard store.standupFor == workspace.id, !inVoice else { return }
            drawerSections = DrawerSection.raw(DrawerSection.parse(drawerSections).union([DrawerSection.standup.rawValue]))
            drawerOpen = true
            store.standupFor = nil
        }
        // "K need you" in the header scrolls to Needs you: open the column first when it is hidden.
        // (#177: the column is the floating bar, so that's expanding it from its pill.)
        .onChange(of: store.focusNeedsYou) { layout?.showNeedsYou() }
        // A notification click on this Workspace's card: the same, also when the click is what put the tab on screen.
        .onChange(of: store.needsYouFocus?.token, initial: true) {
            guard store.needsYouFocus?.workspaceId == workspace.id, !inVoice else { return }
            layout?.showNeedsYou()
        }
    }
}

// `WorkspaceHeader` (two lines: name and actions, then the badge, Agent tools chip and counts) is in WorkspaceHeader.swift.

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
        .motion(Motion.quick, value: state.status)
    }

    /// Who the words are about: "agent" ("agent idle"), or "Workspace agent" in the header's status sentence.
    var subject = "agent"

    private var text: String { subject == "agent" ? words : subject + words.dropFirst("agent".count) }

    private var words: String {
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

/// Needs you on top, then the Projects list (collapsible), Automations, and Closed. The header's "K need you" scrolls
/// back here.
///
/// #177: the floating Needs-you bar's content: its title row (count, collapse button), Needs you, then Artifacts. The
/// Projects `TodoList` is gone from here (TodoListView.swift stays: `WorkspaceSnapshot` still draws it).
///
/// Aqua redesign: the column is the design's centrepiece. While anything waits it opens with a solid aqua field
/// (`Theme.field`): a huge count numeral with "need you" beside it, the current card as a paper card, the rest as a
/// hairline queue (`NeedsYouView(queue: true)`), then "N more · Cleared N". Below the field, on the sidebar's tinted
/// paper, sit the PRs and Artifacts. When nothing waits the field is paper too, with a calm empty state.
struct WorkspaceRightColumn: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let _ = RenderProbe.hit("needsYouBar")
        // One accordion per Workspace, so its open section (stored per Workspace) is read again on a switch.
        WorkspaceAccordionColumn(workspace: workspace).id(workspace.id)
        .background(Theme.chrome)
        .task(id: workspace.id) { await store.loadAttention(workspaceId: workspace.id) }
    }
}

/// The right column's content, without its scroll view (the off-screen renders draw it as is): the field, then the
/// PRs and Artifacts on paper.
struct WorkspaceColumnContent: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let system = store.systemCards.count
        let count = store.attentionItems(workspace.id).count + system
        let waiting = count > 0
        VStack(alignment: .leading, spacing: 0) {
            WorkspaceNeedsField(workspace: workspace, count: count, showsCollapse: true)
            // Projects, Sessions and closed ones as one nested todo list, Archived below (TodoListView.swift).
            // #177: no longer here; the tab strip and ⌘K reach the Sessions.
            // Automations, Prod watch, Standup, Requests and the Playbook: the side drawer (WorkspaceDrawer.swift).
            // Below the field, on paper (never inside the aqua): the Session PRs and the Artifacts.
            VStack(alignment: .leading, spacing: 26) {
                WorkspacePullRequestsSection(workspaceId: workspace.id)
                WorkspaceArtifactsSection(workspace: workspace)
                WorkspaceCanvasesSection(workspace: workspace)
            }
            // On the column, not the section: the section draws nothing (so runs no task) until the first read is in.
            .loadsWorkspacePullRequests(workspace.id)
            .padding(.horizontal, 20)
            .padding(.top, 26)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        // The column changing between the aqua field and the empty paper state, and the count's own change.
        .motion(Motion.standard, value: waiting)
        .motion(Motion.standard, value: count)
    }
}

/// The aqua field (paper when nothing waits): the count numeral, This Mac's cards, the current card and the queue.
/// Shared by the stacked column (`WorkspaceColumnContent`, the off-screen renders) and the accordion's Needs-you section.
struct WorkspaceNeedsField: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var count: Int
    var showsCollapse: Bool
    /// Keyboard control (⌥← / ⌥→, Return): false while the field's section is folded; `reveal` unfolds it.
    var revealed = true
    var reveal: () -> Void = {}

    var body: some View {
        let system = store.systemCards.count
        let waiting = count > 0
        let ink = NeedsInk(onField: waiting)
            VStack(alignment: .leading, spacing: 0) {
                NeedsYouFieldHeader(count: count, workspaceId: workspace.id, showsCollapse: showsCollapse)
                // The load guard's cards (#181) concern every Workspace on this Mac: shown above this one's.
                // (`SystemNeedsYouGroup` draws its heading in the page's inks; on the field the same group is
                // drawn here with the field's.)
                if system > 0 {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("This Mac").font(Theme.font(18, .bold)).tracking(-0.5).foregroundStyle(ink.strong)
                            Text("\(system) waiting").font(Theme.font(12)).foregroundStyle(ink.muted)
                                .contentTransition(.numericText())
                            Spacer(minLength: 0)
                        }
                        NeedsYouView(scope: SystemCards.scope)
                    }
                    .padding(.top, 22)
                    .motionTransition(Motion.item)
                }
                // The bar header above carries the title and count: the card shows only "1 of N".
                NeedsYouView(workspace: workspace, titled: false, queue: true).id("needs-you")
                    .padding(.top, waiting ? 22 : 14)
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            .padding(.bottom, 22)
            .frame(maxWidth: .infinity, alignment: .leading)
            .environment(\.onNeedsField, waiting)
            // Solid aqua while anything waits, paper when nothing does. It reaches up past the top so a pull
            // on the scroll view never shows a strip of the ground above it.
            .background((waiting ? Theme.field : Theme.page).padding(.top, -800))
            .needsYouKeyboard(workspaceId: workspace.id, revealed: revealed, reveal: reveal)
    }
}

/// The top of the "Needs you" field: the count as a huge numeral with "need you" beside it, and the collapse button
/// (⌥⌘N) at the top-trailing corner. With nothing waiting it is the calm empty state on paper: "All clear".
struct NeedsYouFieldHeader: View {
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    @Environment(\.onNeedsField) private var onField
    var count: Int
    var workspaceId: String
    /// False in the accordion, where the section's own sticky header carries the collapse button and the pager.
    var showsCollapse = true

    var body: some View {
        let ink = NeedsInk(onField: onField)
        ZStack(alignment: .topTrailing) {
            Group {
                if count > 0 {
                    HStack(alignment: .lastTextBaseline, spacing: 10) {
                        Text("\(count)").font(Theme.font(132, .bold)).tracking(-9).monospacedDigit()
                            .foregroundStyle(ink.strong)
                            .lineLimit(1).minimumScaleFactor(0.4)
                            .contentTransition(.numericText())
                            // The numeral's own side bearing and line box: pull it to the field's edge and tighten it.
                            .padding(.leading, -6).padding(.vertical, -22)
                        Text(count == 1 ? "needs\nyou" : "need\nyou").font(Theme.font(24, .bold)).tracking(-0.7)
                            .lineSpacing(-4)
                            .foregroundStyle(ink.strong)
                            .fixedSize()
                        Spacer(minLength: 0)
                    }
                    .padding(.top, 8)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(count == 1 ? "1 needs you" : "\(count) need you")
                    .accessibilityAddTraits(.isHeader)
                    .motionTransition(Motion.item)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("All clear").font(Theme.font(34, .bold)).tracking(-1.4).foregroundStyle(ink.strong)
                            .accessibilityAddTraits(.isHeader)
                        Text("Nothing needs you. A question, a PR to merge or a decision shows up here the moment an agent has one.")
                            .font(Theme.font(13.5)).foregroundStyle(ink.muted).lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 34).padding(.trailing, 8)
                    .motionTransition(Motion.item)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // The pager and the collapse button share the top row, centred on each other: the same action, shortcut and
            // labels as `NeedsYouCollapseButton`.
            if showsCollapse {
                HStack(spacing: 8) {
                    NeedsYouPager(workspaceId: workspaceId, ink: ink)
                    Button { layout?.toggleNeedsYou() } label: {
                        Image(systemName: "sidebar.right").font(.system(size: 12))
                            .frame(width: 28, height: 24)
                    }
                    .buttonStyle(FieldIconButtonStyle(ink: ink))
                    .focusEffectDisabled()
                    .help("Collapse Inbox (⌥⌘N)")
                    .accessibilityLabel("Collapse Inbox")
                }
            }
        }
    }
}

/// A small icon button on the field or on paper: `NeedsInk`'s muted tone, a soft capsule ground on hover.
struct FieldIconButtonStyle: ButtonStyle {
    var ink: NeedsInk

    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .foregroundStyle(hovering ? ink.strong : ink.muted)
                .background(Capsule().fill(hovering ? ink.hover : .clear))
                .opacity(configuration.isPressed ? 0.6 : 1)
                .contentShape(Rectangle())
                .animation(Motion.quick, value: hovering)
        }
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
                ForEach(projects) { o in
                    ProjectRow(orchestrator: o)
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
                    ForEach(closed) { c in
                        row(c)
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
