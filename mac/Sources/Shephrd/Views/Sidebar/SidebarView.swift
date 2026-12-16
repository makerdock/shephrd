import SwiftUI

/// Left column: the window strip and server switcher (also the Machines entry), "Supervisor" (the Overview page: Needs you and each project's standup across every
/// Workspace), then the Workspaces | Ideas tabs (`SidebarTabs`: the Workspaces with "Today with agents", and the ideas
/// being shaped), then, pinned above the fleet summary footer (with the load indicator), the selected Workspace's
/// "Closed & archived" Sessions (`ClosedSessionsSection`). Overview, Closed & archived and the footer apply to both
/// tabs, so they stay pinned outside them.
struct SidebarView: View {
    /// The tabs' live swipe; nil makes its own. Snapshots and tests pass one to drive a drag.
    var swipe: SidebarSwipe?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Room for the traffic lights; drags the window. The sidebar is an inset panel (`RootView`), so the strip is
            // `panelInset` shorter than the old 52 pt and everything under it stays where it was.
            WindowDragArea().frame(height: 52 - Theme.panelInset)
                // The logo mark, trailing the traffic lights; it ignores clicks so the strip still drags the window.
                // Then the sidebar's toggle (⌃⌘S): hides it, or, in the hover-peek, keeps it open.
                .overlay(alignment: .trailing) {
                    HStack(spacing: 10) {
                        ShephrdMark().fill(Theme.icon).frame(width: 16, height: 16)
                            .allowsHitTesting(false)
                            .accessibilityLabel("Shephrd")
                        SidebarToggleButton()
                    }
                    .padding(.trailing, 10)
                }

            // Which server the whole window shows (This Mac, or a paired remote box); `ServerSwitcher.swift`. It is also
            // the Machines entry: the name opens the Machines page (servers, paired devices, Instabox boxes and NoMac,
            // `Views/Machines`), the chevron switches server.
            ServerSwitcher(opensMachines: true)
                .padding(.horizontal, 10)
                .padding(.bottom, 6)

            OverviewRow()
                .padding(.horizontal, 10)
                .padding(.bottom, 8)

            // Workspaces | Ideas, swipeable (`SidebarTabs.swift`).
            SidebarTabs(swipe: swipe)

            // The selected Workspace's closed and archived Sessions, collapsed by default (ClosedSessionsSection.swift):
            // the way back to them since the Projects list left the Workspace tab (#177).
            ClosedSessionsSection()
            FleetSummary()
        }
        // The floating panel (`floatingPanel()`) draws the fill; none here, so the sidebar reads as one panel.
        // Aqua redesign: the selected row's ink shape slides between rows (`SidebarSelectionMotion`).
        .modifier(SidebarSelectionMotion())
    }
}

/// "+ Reopen or add a Workspace", "+ Book time with an agent": a quiet line that adds something to the list above it.
private struct SidebarAddLabel: View {
    var title: String

    var body: some View {
        HStack(spacing: 6) {
            Text("+").font(Theme.font(13)).foregroundStyle(Theme.text).accessibilityHidden(true)
            Text(title).font(Theme.font(13)).foregroundStyle(Theme.text).lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
    }
}

/// The Workspaces tab: every open Workspace, "Reopen or add a Workspace", the archived ones, then today's calendar.
struct SidebarWorkspacesPage: View {
    @Environment(AppStore.self) private var store
    @AppStorage("showArchivedWorkspaces") private var showArchived = false
    @State private var showAddWorkspace = false

    var body: some View {
        let _ = RenderProbe.hit("sidebarWorkspacesPage")
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                VStack(spacing: 2) {
                    ForEach(store.activeWorkspaces) { ws in WorkspaceRow(workspace: ws).motionTransition(Motion.item) }
                    // Reopen a repo that had a Workspace, or open one on another repo (AddWorkspaceSheet).
                    Button { showAddWorkspace = true } label: {
                        SidebarAddLabel(title: "Reopen or add a Workspace")
                    }
                    .buttonStyle(RowButtonStyle())
                }
                .padding(.horizontal, 10)
                .motion(value: store.activeWorkspaces.map(\.id))

                let archived = store.archivedWorkspaces
                if !archived.isEmpty {
                    Button { withAnimation(Motion.standard) { showArchived.toggle() } } label: {
                        HStack(spacing: 6) {
                            Text("Archived").font(Theme.font(11, .medium)).foregroundStyle(Theme.text)
                            Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold))
                                .foregroundStyle(Theme.icon)
                                .rotationEffect(.degrees(showArchived ? 90 : 0))
                            Spacer()
                            Text("\(archived.count)").font(Theme.mono(11)).foregroundStyle(Theme.text)
                                .contentTransition(.numericText())
                        }
                        .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Archived, \(archived.count)")
                    .accessibilityValue(showArchived ? "expanded" : "collapsed")
                    if showArchived {
                        VStack(spacing: 2) {
                            ForEach(archived) { ws in WorkspaceRow(workspace: ws).opacity(0.6) }
                        }
                        .padding(.horizontal, 10)
                        .motionTransition(Motion.item)
                    }
                }

                SectionLabel(title: "Today with agents", count: store.todayMeetings.count)
                VStack(spacing: 2) {
                    ForEach(store.todayMeetings) { m in MeetingRow(meeting: m).motionTransition(Motion.item) }
                    Button { store.showBooking = true } label: {
                        SidebarAddLabel(title: "Book time with an agent")
                    }
                    .buttonStyle(RowButtonStyle())
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 12)
                .motion(value: store.todayMeetings.map(\.id))
            }
        }
        .scrollIndicators(.never)
        .sheet(isPresented: $showAddWorkspace) { AddWorkspaceSheet() }
    }
}

/// The Ideas tab: the quick-add field, every idea, "New idea" and the archived ones (`IdeasSection`).
struct SidebarIdeasPage: View {
    var body: some View {
        let _ = RenderProbe.hit("sidebarIdeasPage")
        ScrollView {
            IdeasSection(showsLabel: false)
        }
        .scrollIndicators(.never)
    }
}

struct SectionLabel: View {
    var title: String
    var count: Int
    var body: some View {
        // Aqua redesign (the mock's `.side h2`): a small muted head, the count in mono at the trailing edge.
        HStack {
            Text(title).font(Theme.font(11, .medium)).foregroundStyle(Theme.text)
            Spacer()
            Text("\(count)").font(Theme.mono(11)).foregroundStyle(Theme.text)
                .contentTransition(.numericText())
                .motion(Motion.quick, value: count)
        }
        .padding(.horizontal, 20)
        .padding(.top, 18)
        .padding(.bottom, 6)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// One slot on today's calendar.
struct MeetingRow: View {
    @Environment(AppStore.self) private var store
    var meeting: Meeting

    private var live: Bool { meeting.status == .live }
    private var orchestrator: Orchestrator? {
        // nil means the headless Workspace agent (no tab of its own).
        meeting.orchestratorId.flatMap { store.orchestrator($0) }
    }
    private var needsYou: Bool { !live && (orchestrator?.needsYou ?? false) }
    private var alignment: Alignment? { store.alignment(forMeeting: meeting.id) }
    private var dashed: Bool { !meeting.chips.isEmpty && meeting.status == .scheduled }

    var body: some View {
        Button {
            if let o = orchestrator { store.jump(to: o.id) } else if meeting.orchestratorId == nil { store.openWorkspaceAgent(meeting.workspaceId) }
        } label: {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    if live {
                        Text("Now").font(Theme.font(12, .semibold)).foregroundStyle(Theme.textStrong)
                        Text(Fmt.clock(meeting.startsAt)).font(Theme.font(11)).foregroundStyle(Theme.text)
                    } else {
                        Text(Fmt.clock(meeting.startsAt)).font(Theme.font(12)).foregroundStyle(Theme.text)
                    }
                }
                .frame(width: 36, alignment: .leading)

                VStack(alignment: .leading, spacing: 2) {
                    Text(meeting.title).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    if let sub = meeting.subtitle ?? defaultSubtitle {
                        Text(sub).font(Theme.font(11)).foregroundStyle(Theme.text).lineLimit(1)
                    }
                    if !meeting.chips.isEmpty {
                        HStack(spacing: 4) {
                            ForEach(meeting.chips, id: \.self) { chip in
                                Text(chip).font(Theme.font(10, .medium)).foregroundStyle(Theme.text)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 1)
                                    .overlay(Capsule().strokeBorder(Theme.ink5, style: StrokeStyle(lineWidth: 1, dash: dashed ? [3, 2] : [])))
                            }
                        }
                        .padding(.top, 6)
                    } else if let a = alignment {
                        HStack(spacing: 8) {
                            Pips(colors: pipColors(a))
                            Text("\(a.answeredCount)/\(a.total)")
                                .font(Theme.font(10, .medium)).foregroundStyle(Theme.textStrong)
                                .padding(.horizontal, 6).padding(.vertical, 0.5)
                                .background(Capsule().fill(Theme.ink2))
                        }
                        .padding(.top, 6)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if live {
                    Button { store.join(meeting) } label: {
                        Image(systemName: "mic").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.onInk)
                            .frame(width: 24, height: 24)
                            .background(Circle().fill(Theme.ink))
                    }
                    .buttonStyle(.plain)
                    .help("Join: answer the agent's questions out loud")
                } else if needsYou {
                    NeedsDot(size: 7).padding(.top, 6)
                }
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(live ? Theme.raised : .clear))
            .overlay {
                if dashed {
                    RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.ink5, style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
                }
            }
        }
        .buttonStyle(RowButtonStyle())
    }

    private var defaultSubtitle: String? {
        "\(meeting.orchestratorId == nil ? "Workspace agent" : (orchestrator?.displayName ?? meeting.kind.rawValue.capitalized)) · \(meeting.durationMin) min"
    }

    private func pipColors(_ a: Alignment) -> [Color] {
        let current = a.questions.firstIndex { $0.answer == nil }
        return (0..<max(a.total, 1)).map { i in
            if i < a.questions.count, a.questions[i].answer != nil { return Theme.textStrong }
            if i == current && (a.status == .live || a.status == .paused) {
                return needsYou ? Theme.field : (live ? Theme.text : Theme.ink4)
            }
            return Theme.ink4
        }
    }
}

/// The sidebar's first entry: opens the Overview page in the main area, with the "Needs you" count across Workspaces.
struct OverviewRow: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let count = store.overviewNeedsYou.count
        // Aqua redesign: the one selected row follows the page shown (`ShellRoute.sidebarSelection`), so an idea's or
        // the Machines page's row is the selected one while that page covers the Overview. No glyph, as in the mock.
        let selected = ShellRoute.sidebarSelection(store) == "overview"
        Button { store.openOverview() } label: {
            HStack(spacing: 10) {
                Text("Supervisor").font(Theme.font(14, .medium)).foregroundStyle(SidebarRowInk.title(selected))
                Spacer(minLength: 4)
                if count > 0 { AttentionBadge(count: count).motionTransition(Motion.overlay) }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(minHeight: 36)
            .motion(Motion.quick, value: count > 0)
        }
        .buttonStyle(SidebarRowStyle(selected: selected))
        .help("Inbox and each project's standup, across every Workspace")
        .accessibilityLabel(count > 0 ? "Supervisor, \(count) need you" : "Supervisor")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct WorkspaceRow: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let projects = store.projects(in: workspace)
        let running = store.runningAgents(in: workspace)
        let needsYou = projects.contains(where: \.needsYou)
        // Aqua redesign: selected only while its page is the one shown (not under the Overview, an idea or Machines).
        let selected = ShellRoute.sidebarSelection(store) == "workspace:\(workspace.id)"
        Button { store.select(workspace: workspace.id) } label: {
            HStack(spacing: 10) {
                // The project's logo (`Workspace.logo`), else its monogram tile.
                WorkspaceLogoView(workspace: workspace, size: 20)
                VStack(alignment: .leading, spacing: 1) {
                    Text(workspace.displayName).font(Theme.font(14, .semibold)).tracking(-0.14)
                        .foregroundStyle(SidebarRowInk.title(selected)).lineLimit(1)
                    // The mock's status line: "10 projects · idle", "3 projects · 2 working".
                    Text("\(Fmt.plural(projects.count, "project")) · \(running > 0 ? "\(running) working" : "idle")")
                        .font(Theme.font(12)).foregroundStyle(SidebarRowInk.detail(selected)).lineLimit(1)
                }
                Spacer(minLength: 4)
                let attention = store.attentionCount(workspace.id)
                if attention > 0 { AttentionBadge(count: attention) } else if needsYou { NeedsDot(size: 7, ring: SidebarRowInk.title(selected)) } else if store.hasUnread(workspace) && store.selectedWorkspace?.id != workspace.id {
                    // New activity since you last opened it; keeps the Workspace out of Archived.
                    // Aqua redesign: an ink dot. Unread is not "needs you", so it is not aqua.
                    Circle().fill(Theme.ink).frame(width: 6, height: 6)
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
        }
        .buttonStyle(SidebarRowStyle(selected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .contextMenu {
            Button("Standup") { store.openStandup(workspace.id) }
            Divider()
            if workspace.root != nil {
                RunnerDefaultPicker(current: workspace.runnerDefault) { store.setRunnerDefault(workspace, $0) }
                Divider()
            }
            if store.isArchived(workspace) {
                Button("Unarchive") { store.unarchive(workspace) }
            } else {
                Button("Archive") { store.archive(workspace) }
            }
            if workspace.logo != nil {
                Divider()
                Button(workspace.logo?.isFetching == true ? "Looking for the logo…" : "Refetch logo") { store.refetchLogo(workspace) }
                    .disabled(workspace.logo?.isFetching == true)
            }
        }
    }
}

/// "6 agents running / 1 project needs you", coverage, and this Mac's load (`LoadIndicator`).
///
/// Aqua redesign (the mock's `.foot`): quiet lines under a hairline. The first is coverage and what is running
/// ("All 13 agents shown · 0 running"); then the machine's load ("Mac load OK"). "N projects need you" shows between
/// them, in the accent, only while something waits; the update line only while there is one.
struct FleetSummary: View {
    @Environment(AppStore.self) private var store
    @State private var credits: CreditsStore?

    /// The server whose credits to poll: none in demo mode or while it is away.
    private var creditsServer: String? { !store.demo && store.connection == .online ? store.serverId : nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                CoverageIndicator()
                Text("· \(store.totalRunning) running").font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).fixedSize()
                    .contentTransition(.numericText())
                    .accessibilityLabel(Fmt.plural(store.totalRunning, "agent") + " running")
            }
            if store.projectsNeedingYou > 0 {
                Text("\(Fmt.plural(store.projectsNeedingYou, "project")) \(store.projectsNeedingYou == 1 ? "needs" : "need") you")
                    .font(Theme.font(12, .semibold)).foregroundStyle(Theme.accent).lineLimit(1)
                    .contentTransition(.numericText())
                    .motionTransition(Motion.item)
            }
            // This Mac's load (the server's load guard): CPU, thermal, disk; opens Pause all / Resume all.
            LoadIndicator()
            // Credits and quota: the worst provider in one line (Views/Shell/CreditsStatus.swift).
            if let credits, credits.serverId == store.serverId { CreditsStatus(store: credits) }
            UpdateIndicator()
        }
        .task(id: creditsServer) {
            guard let id = creditsServer else { return }
            let app = store
            // `api` is read at call time (it can be swapped). A reconnect keeps the last reading on screen.
            let polled = credits?.serverId == id ? credits! : CreditsStore(serverId: id) { range, refresh in
                try await app.api.credits(range: range, refresh: refresh)
            }
            credits = polled
            await polled.poll()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 14)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1).padding(.horizontal, 10) }
        .motion(value: store.projectsNeedingYou)
        .motion(Motion.quick, value: store.totalRunning)
    }
}

/// "All N agents shown" (green) or "K agents not shown" (warning), from the server audit plus the app's self-check.
/// Opens the coverage sheet.
struct CoverageIndicator: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let missing = store.agentsNotShown
        let appIssues = (store.selfCheck?.mismatches.count ?? 0) + store.decodeFailureCount
        let good = missing == 0 && appIssues == 0
        Button { store.showCoverage = true } label: {
            // Aqua redesign: plain ink words while all is well (the mock's "All 13 agents shown"); the warning mark and
            // colour only when something is missing.
            HStack(spacing: 6) {
                if !good {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 10)).foregroundStyle(Theme.warning)
                }
                Text(label(missing: missing, appIssues: appIssues))
                    .font(Theme.font(12, .medium)).foregroundStyle(good ? Theme.textStrong : Theme.warning).lineLimit(1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(store.auditProblem.map { "Server audit: \($0)" } ?? "What herdr has vs. what Shephrd shows")
    }

    private func label(missing: Int, appIssues: Int) -> String {
        if store.state == nil { return "Coverage unknown" }
        if missing > 0 { return "\(Fmt.plural(missing, "agent")) not shown" }
        if store.decodeFailureCount > 0 { return "\(Fmt.plural(store.decodeFailureCount, "event")) didn't decode" }
        if appIssues > 0 { return "\(Fmt.plural(appIssues, "coverage issue")) " }
        return "All \(store.agentsTotal) agents shown"
    }
}
