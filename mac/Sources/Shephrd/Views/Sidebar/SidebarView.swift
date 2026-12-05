import SwiftUI

/// Left column: the window strip and server switcher, "Overview" (Needs you and each project's standup across every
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

            // Which server the whole window shows (This Mac, or a paired remote box); `ServerSwitcher.swift`.
            ServerSwitcher()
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
            // Machines: servers, paired devices, Instabox boxes and NoMac (`Views/Machines`).
            SidebarMachinesRow()
                .padding(.horizontal, 10)
                .padding(.bottom, 6)
            FleetSummary()
        }
        // The floating panel (`floatingPanel()`) draws the fill; none here, so the sidebar reads as one panel.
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
                    ForEach(store.activeWorkspaces) { ws in WorkspaceRow(workspace: ws) }
                    // Reopen a repo that had a Workspace, or open one on another repo (AddWorkspaceSheet).
                    Button { showAddWorkspace = true } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "plus").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon).frame(width: 14)
                            Text("Reopen or add a Workspace").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                            Spacer()
                        }
                        .padding(.horizontal, 8).padding(.vertical, 6)
                    }
                    .buttonStyle(RowButtonStyle())
                }
                .padding(.horizontal, 10)

                let archived = store.archivedWorkspaces
                if !archived.isEmpty {
                    Button { showArchived.toggle() } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(Theme.icon)
                                .rotationEffect(.degrees(showArchived ? 90 : 0))
                            Text("Archived").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                            Spacer()
                            Text("\(archived.count)").font(Theme.font(12)).foregroundStyle(Theme.text)
                        }
                        .padding(.horizontal, 18).padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 10)
                    if showArchived {
                        VStack(spacing: 2) {
                            ForEach(archived) { ws in WorkspaceRow(workspace: ws).opacity(0.6) }
                        }
                        .padding(.horizontal, 10)
                    }
                }

                SectionLabel(title: "Today with agents", count: store.todayMeetings.count)
                    .padding(.top, 14)
                VStack(spacing: 2) {
                    ForEach(store.todayMeetings) { m in MeetingRow(meeting: m) }
                    Button { store.showBooking = true } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "plus").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon).frame(width: 14)
                            Text("Book time with an agent").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                            Spacer()
                        }
                        .padding(.horizontal, 8).padding(.vertical, 6)
                    }
                    .buttonStyle(RowButtonStyle())
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 12)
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
        HStack {
            Text(title).font(Theme.font(12.5)).foregroundStyle(Theme.text)
            Spacer()
            Text("\(count)").font(Theme.font(12)).foregroundStyle(Theme.text)
        }
        .padding(.horizontal, 18)
        .padding(.top, 4)
        .padding(.bottom, 8)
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
                        Text("Now").font(Theme.font(12, .semibold)).foregroundStyle(Theme.accent)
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
                        Image(systemName: "mic").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.page)
                            .frame(width: 24, height: 24)
                            .background(Circle().fill(Theme.textStrong))
                    }
                    .buttonStyle(.plain)
                    .help("Join: answer the agent's questions out loud")
                } else if needsYou {
                    Circle().fill(Theme.warning).frame(width: 7, height: 7).padding(.top, 6)
                }
            }
            .padding(8)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(live ? Theme.ink2 : .clear))
            .overlay {
                if dashed {
                    RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.ink5, style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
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
                return needsYou ? Theme.warning : (live ? Theme.accent : Theme.ink4)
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
        Button { store.openOverview() } label: {
            HStack(spacing: 10) {
                Image(systemName: "square.grid.2x2").font(.system(size: 12, weight: .medium))
                    .foregroundStyle(store.showOverview ? Theme.textStrong : Theme.icon).frame(width: 20, height: 20)
                Text("Overview").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                Spacer(minLength: 4)
                if count > 0 { AttentionBadge(count: count) }
            }
            .padding(8)
        }
        .buttonStyle(RowButtonStyle(selected: store.showOverview))
        .help("Needs you and each project's standup, across every Workspace")
    }
}

/// The sidebar's Machines entry, just above the footer (⌘⇧M): opens the Machines page in the main area.
struct SidebarMachinesRow: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        Button { store.openMachines() } label: {
            HStack(spacing: 10) {
                Image(systemName: "server.rack").font(.system(size: 12, weight: .medium))
                    .foregroundStyle(store.showMachines ? Theme.textStrong : Theme.icon).frame(width: 20, height: 20)
                Text("Machines").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                Spacer(minLength: 4)
            }
            .padding(8)
        }
        .buttonStyle(RowButtonStyle(selected: store.showMachines))
        .help("Servers, paired devices, Instabox boxes and NoMac (⇧⌘M)")
    }
}

struct WorkspaceRow: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let projects = store.projects(in: workspace)
        let running = store.runningAgents(in: workspace)
        let needsYou = projects.contains(where: \.needsYou)
        Button { store.select(workspace: workspace.id) } label: {
            HStack(spacing: 10) {
                // The project's logo (`Workspace.logo`), else its monogram tile.
                WorkspaceLogoView(workspace: workspace, size: 20)
                VStack(alignment: .leading, spacing: 2) {
                    Text(workspace.displayName).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Text(Fmt.plural(projects.count, "project")).font(Theme.font(12)).foregroundStyle(Theme.text)
                }
                Spacer(minLength: 4)
                let attention = store.attentionCount(workspace.id)
                if attention > 0 { AttentionBadge(count: attention) } else if needsYou { Circle().fill(Theme.warning).frame(width: 7, height: 7) } else if store.hasUnread(workspace) && store.selectedWorkspace?.id != workspace.id {
                    // New activity since you last opened it; keeps the Workspace out of Archived.
                    Circle().fill(Theme.accent).frame(width: 7, height: 7)
                }
                if running > 0 {
                    HStack(spacing: 5) {
                        Spinner(size: 12)
                        Text("\(running)").font(Theme.font(12)).foregroundStyle(Theme.textStrong)
                    }
                } else {
                    Text("Idle").font(Theme.font(12)).foregroundStyle(Theme.text)
                }
            }
            .padding(8)
        }
        .buttonStyle(RowButtonStyle(selected: !store.showOverview && store.selectedIdeaId == nil && store.selectedWorkspace?.id == workspace.id))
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
struct FleetSummary: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 8) {
                Spinner(size: 11)
                Text(Fmt.plural(store.totalRunning, "agent") + " running").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            if store.projectsNeedingYou > 0 {
                HStack(spacing: 8) {
                    Circle().fill(Theme.warning).frame(width: 7, height: 7).frame(width: 11)
                    Text("\(Fmt.plural(store.projectsNeedingYou, "project")) \(store.projectsNeedingYou == 1 ? "needs" : "need") you")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
            }
            CoverageIndicator()
            // This Mac's load (the server's load guard): CPU, thermal, disk; opens Pause all / Resume all.
            LoadIndicator()
            UpdateIndicator()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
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
            HStack(spacing: 8) {
                Image(systemName: good ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .font(.system(size: 10)).foregroundStyle(good ? Theme.ok : Theme.warning).frame(width: 11)
                Text(label(missing: missing, appIssues: appIssues))
                    .font(Theme.font(12)).foregroundStyle(good ? Theme.ok : Theme.warning).lineLimit(1)
            }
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
