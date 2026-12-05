import SwiftUI

/// The Overview page: two subtabs, picked in the page's header (`OverviewTabPicker`, `OverviewHeader`). **Supervisor**
/// (the default) is the Supervisor's chat (`SupervisorView`); **Standup** is the Updates grid the Overview has always
/// been (`OverviewView`, unchanged). The Needs-you dock shows in both. `renderColumn` and `tab` are for the off-screen
/// renders (`OverviewSnapshot`): a fixed sidebar, and the subtab in place of the store's.
struct OverviewPage: View {
    @Environment(AppStore.self) private var store
    var renderColumn: DetailColumn?
    var tab: OverviewTab?

    init(renderColumn: DetailColumn? = nil, tab: OverviewTab? = nil) {
        self.renderColumn = renderColumn
        self.tab = tab
    }

    var body: some View {
        switch tab ?? store.overviewTab {
        case .supervisor: SupervisorView(renderColumn: renderColumn)
        case .standup: OverviewView(renderColumn: renderColumn)
        }
    }
}

/// "Supervisor | Standup" in the Overview's header.
struct OverviewTabPicker: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        HStack(spacing: 2) {
            ForEach(OverviewTab.allCases) { tab in
                let selected = store.overviewTab == tab
                Button { store.showOverviewTab(tab) } label: {
                    Text(tab.title).font(Theme.font(12, .medium))
                        .foregroundStyle(selected ? Theme.textStrong : Theme.textFaint)
                        .padding(.horizontal, 10).padding(.vertical, 3)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(selected ? Theme.ink2 : Color.clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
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
struct SupervisorHeader: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let settings = store.supervisorSettings
        HStack(spacing: 10) {
            Text("Supervisor").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
            AgentStatusLabel(state: store.agentState(Supervisor.id)).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            Spacer()
            if settings.mode != .on {
                Text(settings.mode == .off ? "Off" : "Read-only")
                    .font(Theme.font(12)).foregroundStyle(Theme.warning)
            }
            if let s = store.supervisorState {
                Text("\(s.turnsToday) / \(settings.caps.turnsPerDay) turns today").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            }
        }
        .frame(minHeight: 26)
        .padding(.horizontal, 28)
        .padding(.top, 22)
        .padding(.bottom, 10)
    }
}
