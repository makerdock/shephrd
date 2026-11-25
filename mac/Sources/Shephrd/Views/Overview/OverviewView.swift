import AppKit
import SwiftUI

/// The Overview page (the sidebar's "Overview"): **Updates** on the left, **Needs you** as a persistent right sidebar.
/// Needs you is the right panel's own card (`NeedsYouView`: one paged card per Workspace, the same buttons), grouped
/// under each Workspace's logo and name, in its own scrolling column. Updates are one `ProjectStandupCard` per
/// Workspace (folder): the project's rolled-up Done / Doing / Needs you / Next, written about the project as a whole;
/// projects waiting on you first, then the most recent, in a masonry grid (`MasonryLayout`: equal columns, natural
/// heights, each card in the shortest column), after the Slack card (`SlackSummaryCard`: the bug reports, feature
/// requests and asks for you in Slack since midnight or 12 hours ago, newest first; left out when there are none). Its header opens the Workspace agent tab. No horizontal
/// carousel (it replaced the PR #15 card strip, docs/screens/overview/). Clicking a card's body starts a voice call
/// with that Workspace's agent: `CallView` in a sheet (`CallController`; fixtures and the scripted call in demo mode).
///
/// The two columns are a `ChatDetailSplit` (the Workspace agent tab's split, `layout.overview.*`): the sidebar is
/// resizable and can be hidden. In a narrow window it folds into the "Needs you N" button in the Updates header and
/// opens over the updates from there. When nothing needs you it stays, with "All clear", so the page never reflows.
struct OverviewView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The sidebar's width and visibility (`layout.overview.*`); the updates take the rest.
    private var detailPrefs = DetailColumnPrefs("overview")
    /// `--render-overview`: a fixed column (default width, shown, optionally open over the updates when narrow) in
    /// place of the user's kept one.
    var renderColumn: DetailColumn?

    /// The voice call open over the page, if any.
    @State private var call: CallController?

    init(renderColumn: DetailColumn? = nil) { self.renderColumn = renderColumn }

    /// A Needs-you card is never narrower than this, so it lays out as it does in the right panel.
    static let cardMinWidth: CGFloat = 320
    /// Updates are a masonry grid (`MasonryLayout`): as many columns as give each standup card at least this much,
    /// up to `standupMaxColumns`.
    static let standupMinWidth: CGFloat = 360
    static let standupMaxColumns = 4
    static let standupSpacing: CGFloat = 18
    static let pagePadding: CGFloat = 28

    var body: some View {
        let column = renderColumn ?? detailPrefs.column
        GeometryReader { geo in
            let total = geo.size.width
            ChatDetailSplit(column: column, total: total) {
                updates(store.allStandups, column: column, total: total)
            } detail: {
                OverviewNeedsYouSidebar(column: column, total: total)
            }
        }
        .background(Theme.surface)
        .task { await store.loadStandups() }
        .sheet(item: $call) { c in
            CallView(controller: c, onClose: { call = nil })
                .frame(width: CallView.size.width, height: CallView.size.height)
                // Closing while the call is live (Esc) ends it, so it never keeps listening off screen.
                .onDisappear { c.hangUp() }
        }
        .task { await store.loadSlackSummary() }
        // The card's summary starts a reply in that Workspace agent's chat: go there, so the composer is in view.
        // (`startReply(to:)` opens the tab itself now: the Workspace agent's, or the Session's the card came from.)
    }

    /// The updates column's width, for the masonry grid's column count.
    private func mainWidth(column: DetailColumn, total: CGFloat) -> CGFloat {
        guard !ChatDetailLayout.isNarrow(total: total), !column.hidden.wrappedValue else { return total }
        return total - ChatDetailLayout.detailWidth(stored: column.width.wrappedValue, total: total) - 1
    }

    // MARK: Calls

    /// A standup card's click: a call with its Workspace's agent. Demo mode runs the scripted call on fixtures.
    private func startCall(_ standup: Standup) {
        guard call == nil else { return }
        let name = store.workspaces.first { $0.id == standup.workspaceId }?.displayName ?? standup.workspaceId
        let c = store.demo
            ? CallController(demoWorkspaceId: standup.workspaceId, workspaceName: name,
                             rail: CallController.demoRail(items: store.attentionItems(standup.workspaceId), standup: standup))
            : CallController(workspaceId: standup.workspaceId, workspaceName: name, api: store.api)
        call = c
        c.start()
    }

    // MARK: Updates

    @ViewBuilder private func updates(_ list: [Standup], column: DetailColumn, total: CGFloat) -> some View {
        let inner = mainWidth(column: column, total: total) - Self.pagePadding * 2
        let masonry = MasonryLayout(minColumnWidth: Self.standupMinWidth, maxColumns: Self.standupMaxColumns,
                                    spacing: Self.standupSpacing, rowSpacing: Self.standupSpacing)
        let content = VStack(alignment: .leading, spacing: 14) {
            if list.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active projects right now.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).padding(.vertical, 6)
            }
            // Pinterest-style: equal columns, natural heights, each card into the shortest column, so the
            // waiting-on-you and newest projects read left to right across the top. A change in the column count
            // (window or sidebar resize) slides the cards to their new places; within a count they just reflow.
            // The Slack card is the first tile (top left), next to the projects (SlackSummaryCard.swift). Nothing to
            // triage (or nothing read yet) leaves it out entirely.
            masonry {
                if let slack = store.slackSummary, slack.showsCard {
                    SlackSummaryCard(summary: slack)
                }
                ForEach(list) { s in
                    ProjectStandupCard(standup: s, workspace: store.workspaces.first { $0.id == s.workspaceId },
                                       onCall: snapshot ? nil : { startCall(s) })
                }
            }
            .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: masonry.columnCount(for: inner))
        }
        .padding(.horizontal, Self.pagePadding)
        .padding(.bottom, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        VStack(alignment: .leading, spacing: 0) {
            updatesHeader(list, column: column, total: total)
            // ImageRenderer can't draw an NSScrollView: the snapshot draws the page whole.
            if snapshot { content } else { ScrollView { content }.scrollIndicators(.automatic) }
        }
    }

    private func updatesHeader(_ list: [Standup], column: DetailColumn, total: CGFloat) -> some View {
        HStack(spacing: 8) {
            Text("Updates").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
            Text(list.count == 1 ? "1 project" : "\(list.count) projects").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            if store.loadingStandups { Spinner(size: 11) }
            Spacer()
            Button { Task { await store.loadStandups() } } label: {
                Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                    .frame(width: 22, height: 22).contentShape(Rectangle())
            }
            .buttonStyle(.plain).help("Refresh the updates").accessibilityLabel("Refresh the updates")
            OverviewNeedsYouToggle(column: column, total: total)
        }
        .padding(.horizontal, Self.pagePadding)
        .padding(.top, 22)
        .padding(.bottom, 14)
    }
}

/// The Updates header's sidebar button. While the sidebar shows, a quiet `sidebar.right` that hides it; while it
/// doesn't (hidden, or a narrow window), "Needs you N" in amber, which opens it (over the updates when narrow).
struct OverviewNeedsYouToggle: View {
    @Environment(AppStore.self) private var store
    var column: DetailColumn
    var total: CGFloat

    var body: some View {
        let shown = column.isShown(total: total)
        let count = store.overviewNeedsYou.count
        Button { column.toggle(total: total) } label: {
            if shown {
                Image(systemName: "sidebar.right").font(.system(size: 13))
            } else {
                HStack(spacing: 6) {
                    Image(systemName: "tray").font(.system(size: 11.5))
                    Text("Needs you")
                    if count > 0 {
                        Text("\(count)").font(Theme.font(11, .bold)).monospacedDigit().foregroundStyle(Theme.page)
                            .padding(.horizontal, 5).frame(minWidth: 17, minHeight: 17)
                            .background(Capsule().fill(Theme.warning))
                    }
                }
            }
        }
        .buttonStyle(QuietButtonStyle(fill: shown ? Theme.ink3 : (count > 0 ? Theme.warning.opacity(0.14) : Theme.ink2),
                                      foreground: Theme.textStrong, size: 12.5,
                                      horizontal: shown ? 9 : 8, vertical: shown ? 6 : 4))
        .help(shown ? "Hide Needs you" : "Show Needs you")
        .accessibilityLabel(shown ? "Hide Needs you" : "Show Needs you, \(count) waiting")
    }
}

/// The Overview's right sidebar: "Needs you N", then each Workspace with something waiting, newest first, as its
/// `OverviewProjectHeader` over its paged `NeedsYouView` (every button as in the Workspace agent tab: options, reply,
/// merge, dismiss, ↑/↓). Scrolls on its own. With nothing waiting, `OverviewAllClear` holds the column.
struct OverviewNeedsYouSidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var column: DetailColumn
    var total: CGFloat

    var body: some View {
        let groups = store.overviewNeedsYouGroups
        let ideaCards = store.ideaCards.count
        let waiting = groups.reduce(0) { $0 + $1.count } + ideaCards
        let content = VStack(alignment: .leading, spacing: 22) {
            if groups.isEmpty && ideaCards == 0 {
                OverviewAllClear().padding(.top, 60)
            } else {
                // The idea checklist's cards (#90), as one more group: they belong to no Workspace.
                IdeaNeedsYouGroup()
                ForEach(groups) { g in
                    VStack(alignment: .leading, spacing: 8) {
                        OverviewProjectHeader(workspace: g.workspace, detail: "\(g.count) waiting")
                        NeedsYouView(workspace: g.workspace)
                    }
                }
            }
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("Needs you").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                if waiting > 0 { AttentionBadge(count: waiting) }
                Spacer()
                // Open over the updates in a narrow window: the Updates header's button is under this column.
                if ChatDetailLayout.isNarrow(total: total) {
                    Button { column.toggle(total: total) } label: {
                        Image(systemName: "xmark").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                            .frame(width: 22, height: 22).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).help("Close Needs you").accessibilityLabel("Close Needs you")
                }
            }
            .frame(height: 22)
            .padding(.horizontal, 18)
            .padding(.top, 22)
            .padding(.bottom, 14)
            if snapshot { content } else { ScrollView { content }.scrollIndicators(.automatic) }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Theme.canvas)
    }
}

/// The sidebar when nothing waits on you: a calm check and one line, so the column keeps its place.
struct OverviewAllClear: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "checkmark.circle").font(.system(size: 20, weight: .regular)).foregroundStyle(Theme.ok)
                .frame(width: 42, height: 42)
                .background(Circle().fill(Theme.ok.opacity(0.1)))
            Text("All clear").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            Text("Nothing is waiting on you. New questions, plans and PRs to merge land here.")
                .font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 260)
        }
        .padding(.vertical, 36).padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.ok.opacity(0.03)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .accessibilityElement(children: .combine)
    }
}

/// A Workspace's heading over its Needs-you card and on its standup card: logo, name, "2 waiting". Click opens its
/// Workspace agent tab.
struct OverviewProjectHeader: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var detail: String

    var body: some View {
        Button { store.openWorkspaceAgentTab(workspace.id) } label: {
            HStack(spacing: 8) {
                WorkspaceLogoView(workspace: workspace, size: 18)
                Text(workspace.displayName).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text(detail).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1)
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Open \(workspace.displayName)")
    }
}

/// A standup's PR as a chip: merged purple, failing checks red, draft grey, else green. Click opens the PR.
struct StandupPRChip: View {
    var pr: StandupPr

    var body: some View {
        let color: Color = pr.state == "merged" ? Theme.merged : pr.checks == "failing" ? Theme.destructive : pr.state == "draft" ? Theme.textFaint : Theme.ok
        Button {
            if let u = URL(string: pr.url) { NSWorkspace.shared.open(u) }
        } label: {
            Pill(text: pr.number.map { "#\($0)" } ?? "PR", fill: color.opacity(0.15), color: color, size: 11) {
                Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull").font(.system(size: 9)).foregroundStyle(color)
            }
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help("Open the pull request")
    }
}
