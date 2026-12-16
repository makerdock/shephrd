import SwiftUI

/// The Overview page: three subtabs, picked in the page's header (`OverviewTabPicker`, `OverviewHeader`). **Overview**
/// (the default, `OverviewSummaryView`) is Needs you across the Workspaces; **Supervisor** is its chat (`SupervisorView`); **Standup** is the Updates grid the Overview has always
/// been (`OverviewView`, unchanged). The Needs-you dock shows on Supervisor and Standup. `renderColumn` and `tab` are for the off-screen
/// renders (`OverviewSnapshot`): a fixed sidebar, and the subtab in place of the store's.
/// Aqua redesign: switching subtabs swaps the page inside the page (`Motion.pageSwap`).
struct OverviewPage: View {
    @Environment(AppStore.self) private var store
    var renderColumn: DetailColumn?
    var tab: OverviewTab?

    init(renderColumn: DetailColumn? = nil, tab: OverviewTab? = nil) {
        self.renderColumn = renderColumn
        self.tab = tab
    }

    var body: some View {
        let current = tab ?? store.overviewTab
        ZStack {
            switch current {
            case .overview: OverviewSummaryView(renderColumn: renderColumn).motionTransition(Motion.pageSwap)
            case .supervisor: SupervisorView(renderColumn: renderColumn).motionTransition(Motion.pageSwap)
            case .standup: OverviewView(renderColumn: renderColumn).motionTransition(Motion.pageSwap)
            }
        }
        .motion(Motion.page, value: current)
    }
}

/// "Supervisor | Standup" in the Overview's header.
/// Aqua redesign: capsule tabs; the selected one is ink, and the ink capsule slides to the tab picked.
struct OverviewTabPicker: View {
    @Environment(AppStore.self) private var store
    @Namespace private var pill

    var body: some View {
        HStack(spacing: 4) {
            ForEach(OverviewTab.allCases) { tab in
                let selected = store.overviewTab == tab
                Button { store.showOverviewTab(tab) } label: {
                    HoverWrap { hovering in
                        Text(tab.title).font(Theme.font(13, .medium))
                            .foregroundStyle(selected ? Theme.onInk : hovering ? Theme.textStrong : Theme.text)
                            .padding(.horizontal, 12)
                            .frame(height: 26)
                            .background {
                                if selected { Capsule().fill(Theme.ink).matchedGeometryEffect(id: "selected", in: pill) }
                            }
                            .contentShape(Capsule())
                            .motion(Motion.quick, value: hovering)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .motion(Motion.standard, value: store.overviewTab)
    }
}

/// The Overview subtab (the default): Needs you across every Workspace, as one centred column. It is the dock's content
/// (`OverviewNeedsYouSidebar`: the total, the current card, each Workspace's queue) given the page instead of a side bar,
/// so there is no second Needs-you UI to keep in step. No dock here: the page is the inbox.
struct OverviewSummaryView: View {
    @Environment(AppStore.self) private var store
    var renderColumn: DetailColumn?

    init(renderColumn: DetailColumn? = nil) { self.renderColumn = renderColumn }

    /// The column's widest: a card reads like the right panel's, not stretched across a wide window.
    static let columnWidth: CGFloat = 640

    var body: some View {
        // The column is given the page's height outright (as the dock does), so its own scroll view has a bound.
        GeometryReader { geo in
            OverviewNeedsYouSidebar(collapsible: false)
                .frame(width: min(Self.columnWidth, geo.size.width), height: geo.size.height, alignment: .top)
                .frame(maxWidth: .infinity, alignment: .top)
        }
        .background(Theme.surface)
    }
}

/// The Supervisor subtab: its chat (`ChatView` on pane `agent:supervisor`, the Workspace agent's own chat code) beside
/// the Needs-you dock, as on the Workspace agent tab.
struct SupervisorView: View {
    @Environment(AppStore.self) private var store
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    var renderColumn: DetailColumn?
    /// Measured height of the composer's bottom section; the floating Needs-you panel stops above it.
    @State private var composerClearance: CGFloat = 96

    init(renderColumn: DetailColumn? = nil) { self.renderColumn = renderColumn }

    var body: some View {
        let collapsed = renderColumn.map { $0.hidden.wrappedValue } ?? layout?.needsYouCollapsed ?? false
        GeometryReader { geo in
            NeedsYouDock(collapsed: collapsed, total: geo.size.width, height: geo.size.height, bottomClearance: composerClearance) {
                VStack(alignment: .leading, spacing: 0) {
                    SupervisorHeader()
                    ChatView(
                        paneId: Supervisor.paneId,
                        orchestrator: nil,
                        placeholder: "Ask the Supervisor about any Workspace…",
                        hint: "It can open repos and instruct the Workspace agents",
                        composerClearance: $composerClearance
                    )
                    .overlay(alignment: .topTrailing) {
                        if collapsed {
                            OverviewNeedsYouToggle(collapsed: true)
                                .padding(.top, 6).padding(.trailing, 16)
                        }
                    }
                }
            } panel: {
                OverviewNeedsYouSidebar()
            }
        }
        .background(Theme.surface)
        .task { await store.loadSupervisor() }
    }
}

/// The chat's title line: "Supervisor", its status, and how many turns it has used today.
/// Aqua redesign: the name is a section head (20 bold); the mode is a small word, the turn count mono.
struct SupervisorHeader: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let settings = store.supervisorSettings
        HStack(spacing: 10) {
            Text("Supervisor").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                .accessibilityAddTraits(.isHeader)
            AgentStatusLabel(state: store.agentState(Supervisor.id)).font(Theme.font(13)).foregroundStyle(Theme.text)
            Spacer()
            if settings.mode != .on {
                FolioTag(settings.mode == .off ? "Off" : "Read-only", tone: Theme.warning)
                    .motionTransition(Motion.item)
            }
            if let s = store.supervisorState {
                Text("\(s.turnsToday) / \(settings.caps.turnsPerDay) turns today").font(Theme.font(12)).monospacedDigit()
                    .foregroundStyle(Theme.textFaint)
                    .contentTransition(.numericText())
                    .motion(Motion.quick, value: s.turnsToday)
            }
        }
        .frame(minHeight: 26)
        .padding(.horizontal, 40)
        .padding(.top, 22)
        .padding(.bottom, 10)
        .motion(Motion.standard, value: settings.mode)
    }
}
