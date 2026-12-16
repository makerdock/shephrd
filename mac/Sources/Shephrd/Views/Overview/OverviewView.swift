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
///
/// #177: the sidebar is the floating Needs-you bar (`NeedsYouDock`), as on the Workspace agent tab: an inset panel the
/// updates reflow beside, collapsed (⌥⌘N, `LayoutPrefs.needsYouCollapsed`, shared with that tab) to the "Needs you N"
/// pill in the Updates header. A page too narrow for both floats the expanded panel over the updates instead.
///
/// Aqua redesign (`design/redesign/mock/app-overview.html`): the page opens with the huge "Overview" title, its status
/// sentence and a Refresh capsule (`FolioHead`); the standup cards are hairline cards (radius 18) in the same masonry;
/// the Needs-you column is the aqua field (`OverviewNeedsYouSidebar`). Cards enter, leave and reorder through `Motion`.
struct OverviewView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Optional: an off-screen render without the window's prefs shows the bar per `renderColumn` (else expanded).
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?

    /// The sidebar's width and visibility (`layout.overview.*`); the updates take the rest.
    private var detailPrefs = DetailColumnPrefs("overview")
    /// `--render-overview`: a fixed column (default width, shown, optionally open over the updates when narrow) in
    /// place of the user's kept one. #177: only its `hidden` is read now, as the bar collapsed to its pill.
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
    static let pagePadding: CGFloat = 40

    var body: some View {
        let column = renderColumn ?? detailPrefs.column
        let collapsed = renderColumn.map { $0.hidden.wrappedValue } ?? layout?.needsYouCollapsed ?? false
        GeometryReader { geo in
            let total = geo.size.width
            NeedsYouDock(collapsed: collapsed, total: total, height: geo.size.height) {
                updates(store.allStandups, column: column, collapsed: collapsed, total: total)
            } panel: {
                OverviewNeedsYouSidebar()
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
        .task { await store.loadSlackSummary(); await store.loadActionItems(); store.startWisprReader() }
        // The card's summary starts a reply in that Workspace agent's chat: go there, so the composer is in view.
        // (`startReply(to:)` opens the tab itself now: the Workspace agent's, or the Session's the card came from.)
    }

    /// The updates column's width, for the masonry grid's column count.
    private func mainWidth(collapsed: Bool, total: CGFloat) -> CGFloat {
        NeedsYouDockLayout.pageWidth(total: total, collapsed: collapsed)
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

    @ViewBuilder private func updates(_ list: [Standup], column: DetailColumn, collapsed: Bool, total: CGFloat) -> some View {
        let inner = mainWidth(collapsed: collapsed, total: total) - Self.pagePadding * 2
        let masonry = MasonryLayout(minColumnWidth: Self.standupMinWidth, maxColumns: Self.standupMaxColumns,
                                    spacing: Self.standupSpacing, rowSpacing: Self.standupSpacing)
        let content = VStack(alignment: .leading, spacing: 14) {
            if list.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active projects right now.")
                    .font(Theme.font(14)).foregroundStyle(Theme.text).padding(.vertical, 6)
                    .motionTransition(Motion.item)
                // Loading with nothing to show yet: two standing skeleton cards, replaced by the real ones.
                if store.loadingStandups {
                    masonry {
                        ForEach(0..<2, id: \.self) { _ in
                            FolioSkeleton(lines: 5).padding(20).folioCard()
                        }
                    }
                    .motionTransition(Motion.item)
                }
            }
            // Pinterest-style: equal columns, natural heights, each card into the shortest column, so the
            // waiting-on-you and newest projects read left to right across the top. A change in the column count
            // (window or sidebar resize) slides the cards to their new places; within a count they just reflow.
            // The Slack card is the first tile (top left), next to the projects (SlackSummaryCard.swift). Nothing to
            // triage (or nothing read yet) leaves it out entirely.
            masonry {
                if let slack = store.slackSummary, slack.showsCard {
                    SlackSummaryCard(summary: slack)
                        .motionTransition(Motion.item)
                }
                if let items = store.actionItems, items.showsCard {
                    ActionItemsCard(summary: items)
                        .motionTransition(Motion.item)
                }
                ForEach(list) { s in
                    ProjectStandupCard(standup: s, workspace: store.workspaces.first { $0.id == s.workspaceId },
                                       onCall: snapshot ? nil : { startCall(s) })
                        .motionTransition(Motion.item)
                }
            }
            // (Was `.smooth(duration: 0.25)`; now the app's one curve, and `motion` drops it with Reduce Motion.)
            .motion(Motion.standard, value: masonry.columnCount(for: inner))
        }
        .padding(.horizontal, Self.pagePadding)
        .padding(.bottom, 28)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Cards entering, leaving and changing order (a project starts waiting on you, a fresh standup), and the Slack
        // card coming and going.
        .motion(Motion.standard, value: list.map(\.id))
        .motion(Motion.standard, value: store.slackSummary?.showsCard == true)
        .motion(Motion.standard, value: store.actionItems?.showsCard == true)
        .motion(Motion.standard, value: store.loadingStandups)
        VStack(alignment: .leading, spacing: 0) {
            updatesHeader(list, collapsed: collapsed)
            // ImageRenderer can't draw an NSScrollView: the snapshot draws the page whole.
            if snapshot { content } else { ScrollView { content }.scrollIndicators(.automatic) }
        }
    }

    /// The page's head: "Overview", the status sentence ("4 Workspaces, 13 agents, none running. 21 need you. Updated
    /// 4m ago"), Refresh, and the collapsed bar's pill. (It was a small "Updates · N projects" row with an icon button.)
    private func updatesHeader(_ list: [Standup], collapsed: Bool) -> some View {
        let waiting = store.overviewNeedsYou.count + store.supervisorCards.count
        let running = store.totalRunning
        let agents = list.reduce(0) { $0 + $1.agents }
        let updated = list.map(\.generatedAt).max()
        return FolioHead(title: "Overview") {
            (FolioSentence.strong("\(Fmt.plural(list.count, "Workspace")), \(Fmt.plural(agents, "agent")), \(running == 0 ? "none" : "\(running)") running.")
                + (waiting > 0 ? FolioSentence.need("  \(waiting) need\(waiting == 1 ? "s" : "") you.") : FolioSentence.muted("  Nothing needs you."))
                + (updated.map { FolioSentence.muted("  Updated \(Fmt.ago($0))") } ?? Text("")))
                .lineLimit(2)
                .contentTransition(.numericText())
                .motion(Motion.standard, value: [list.count, agents, running, waiting])
                .accessibilityElement(children: .combine)
        } action: {
            HStack(spacing: 8) {
                Button { Task { await store.loadStandups() } } label: {
                    HStack(spacing: 6) {
                        Text(store.loadingStandups ? "Refreshing" : "Refresh")
                        if store.loadingStandups {
                            Spinner(size: 11).motionTransition(Motion.item)
                        } else {
                            Image(systemName: "arrow.clockwise").font(.system(size: 10.5, weight: .semibold)).motionTransition(Motion.item)
                        }
                    }
                }
                .buttonStyle(FolioButtonStyle())
                .disabled(store.loadingStandups)
                .motion(Motion.quick, value: store.loadingStandups)
                .help("Refresh the updates").accessibilityLabel("Refresh the updates")
                OverviewNeedsYouToggle(collapsed: collapsed)
            }
            .motion(Motion.standard, value: collapsed)
        }
        .padding(.horizontal, Self.pagePadding)
        .padding(.top, 34)
        .padding(.bottom, 22)
    }
}

/// The Updates header's sidebar button. While the sidebar shows, a quiet `sidebar.right` that hides it; while it
/// doesn't (hidden, or a narrow window), "Needs you N" in amber, which opens it (over the updates when narrow).
///
/// #177: the collapsed bar's pill (`NeedsYouPill`); nothing while the bar is expanded (its own header collapses it).
struct OverviewNeedsYouToggle: View {
    @Environment(AppStore.self) private var store
    var collapsed: Bool

    var body: some View {
        if collapsed {
            NeedsYouPill(count: store.overviewNeedsYou.count)
                .motionTransition(Motion.item)
        }
    }
}

/// The Overview's right sidebar: "Needs you N", then each Workspace with something waiting, newest first, as its
/// `OverviewProjectHeader` over its paged `NeedsYouView` (every button as in the Workspace agent tab: options, reply,
/// merge, dismiss, ↑/↓). Scrolls on its own. With nothing waiting, `OverviewAllClear` holds the column.
/// #177: the floating Needs-you bar's content; its title row (`NeedsYouBarHeader`) carries the collapse button.
///
/// Aqua redesign: the column is the aqua field while anything waits (paper again on All clear). It opens with the huge
/// total ("21 need you"), then ONE current card (the paged `NeedsYouView` of the Workspace in focus, as it is), then the
/// queue: each Workspace's other cards as one-line rows with a mono age, under its name and "showing 2 of 10 more".
/// Clicking a row brings that card up as the current one; a Workspace's name still opens its agent tab.
struct OverviewNeedsYouSidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    /// False on the Overview subtab, where the column is the page and has no dock to collapse.
    var collapsible = true
    /// The Workspace whose card is the current one; nil (or one with nothing left) means the newest group's.
    @State private var focus: String?

    /// How many queued rows a Workspace shows before "showing N of M more".
    static let queueRows = 3

    var body: some View {
        let groups = store.overviewNeedsYouGroups
        let ideaCards = store.ideaCards.count
        let systemCards = store.systemCards.count
        let supervisorCards = store.supervisorCards.count
        let waiting = groups.reduce(0) { $0 + $1.count } + ideaCards + systemCards + supervisorCards
        let clear = groups.isEmpty && ideaCards == 0 && systemCards == 0 && supervisorCards == 0
        let current = groups.first { $0.id == focus } ?? groups.first
        let content = VStack(alignment: .leading, spacing: 22) {
            if clear {
                OverviewAllClear().padding(.top, 60)
                    .motionTransition(Motion.item)
            } else {
                // The load guard's cards (#181): this Mac, not a Workspace, so a group of their own, first.
                SystemNeedsYouGroup()
                // The Supervisor's own cards (T9): it belongs to no Workspace either.
                SupervisorNeedsYouGroup()
                // The idea checklist's cards (#90), as one more group: they belong to no Workspace.
                IdeaNeedsYouGroup()
                // The current card: the focused Workspace's paged card (↑/↓, every button), unchanged.
                if let current {
                    NeedsYouView(workspace: current.workspace, showsCleared: false)
                        .id(current.id)
                        .motionTransition(Motion.pageSwap)
                }
                ForEach(groups) { g in
                    OverviewQueueGroup(group: g, isCurrent: g.id == current?.id) { item in
                        withAnimation(Motion.standard) {
                            store.attentionCurrent[g.id] = item.id
                            focus = g.id
                        }
                    }
                    .motionTransition(Motion.item)
                }
            }
            // Cards that cleared themselves, across every Workspace (ClearedViews.swift). Under All clear too: the last
            // card clearing itself is when you look for it. On the aqua field only while something waits.
            ClearedRow(workspaceId: nil).environment(\.onNeedsField, !clear)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .motion(Motion.standard, value: groups.map(\.id))
        .motion(Motion.standard, value: current?.id)
        VStack(alignment: .leading, spacing: 0) {
            // Open over the updates in a narrow window: the Updates header's button is under this column.
            // (#177: the collapse button in the title row closes it, wide or narrow.)
            // (Aqua redesign: the title row is the huge total, `OverviewNeedsYouTotal`, in place of `NeedsYouBarHeader`.)
            OverviewNeedsYouTotal(count: waiting, collapsible: collapsible)
                .padding(.horizontal, 16)
                .padding(.top, OverviewNeedsYouTotal.topInset(waiting))
                .padding(.bottom, OverviewNeedsYouTotal.bottomInset(waiting))
            if snapshot { content } else { ScrollView { content }.scrollIndicators(.automatic) }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        // Aqua only while something waits on you.
        .background(clear ? Theme.page : Theme.field)
        .motion(Motion.page, value: clear)
    }
}

/// The aqua column's title: the total, huge, with "need you" beside it, and the collapse button (⌥⌘N). With nothing
/// waiting it is a plain "Inbox" on paper.
struct OverviewNeedsYouTotal: View {
    @Environment(LayoutPrefs.self) private var layout: LayoutPrefs?
    var count: Int
    var collapsible = true

    /// The column's insets around the title. The digit sits in a box pulled in at the bottom only, so it gets a
    /// shorter top inset and a longer bottom one than the plain "Inbox".
    static func topInset(_ count: Int) -> CGFloat { count > 0 ? 8 : 18 }
    static func bottomInset(_ count: Int) -> CGFloat { count > 0 ? 36 : 20 }

    var body: some View {
        HStack(alignment: .bottom, spacing: 10) {
            if count > 0 {
                Text("\(count)")
                    .font(Theme.font(104, .bold)).tracking(-7).monospacedDigit()
                    .foregroundStyle(Theme.onField)
                    .lineLimit(1).minimumScaleFactor(0.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, -5)
                    // The glyphs' own line box is taller than the digits: pull the row in to the mock's 0.78 leading.
                    // Only the bottom is pulled in (the top of the box sits above the digit's top, and a negative top
                    // inset put the glyph over the column's edge, clipping it).
                    .padding(.bottom, -36)
                    .contentTransition(.numericText())
                    .motion(Motion.standard, value: count)
                Text(count == 1 ? "needs\nyou" : "need\nyou")
                    .font(Theme.font(22, .bold)).tracking(-0.66).lineSpacing(-4)
                    .foregroundStyle(Theme.onField)
                    .fixedSize()
                    .padding(.bottom, 6)
            } else {
                Text("Inbox").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
            }
            Spacer(minLength: 0)
            if collapsible {
            Button { layout?.toggleNeedsYou() } label: {
                Image(systemName: "sidebar.right").font(.system(size: 12, weight: .medium))
                    .foregroundStyle(count > 0 ? Theme.onFieldMuted : Theme.icon)
                    .frame(width: 26, height: 26).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusEffectDisabled()
            .help("Collapse Inbox (⌥⌘N)")
            .accessibilityLabel("Collapse Inbox")
            .frame(maxHeight: .infinity, alignment: .top)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// One Workspace in the aqua queue: its name (opens its agent tab) with "showing 2 of 10 more" or "3 waiting", then its
/// cards that are not the current one, a line each: the title and a mono age. A row's click makes it the current card.
struct OverviewQueueGroup: View {
    @Environment(AppStore.self) private var store
    var group: OverviewNeedsYouGroup
    /// This Workspace's card is the one shown above: its current item is left out of the rows.
    var isCurrent: Bool
    var show: (AttentionItem) -> Void

    var body: some View {
        let items = store.attentionItems(group.id)
        let shownId: String? = isCurrent && !items.isEmpty ? items[min(store.currentAttentionIndex(group.id), items.count - 1)].id : nil
        let queue = items.filter { $0.id != shownId }
        let rows = Array(queue.prefix(OverviewNeedsYouSidebar.queueRows))
        if !queue.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { store.openWorkspaceAgentTab(group.workspace.id) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(group.workspace.displayName).font(Theme.font(18, .bold)).tracking(-0.54)
                            .foregroundStyle(Theme.onField).lineLimit(1)
                        Text(Self.note(shown: rows.count, queued: queue.count, isCurrent: isCurrent))
                            .font(Theme.font(12)).foregroundStyle(Theme.onFieldMuted).lineLimit(1)
                            .contentTransition(.numericText())
                        Spacer(minLength: 0)
                    }
                    .padding(.bottom, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open \(group.workspace.displayName)")
                ForEach(rows) { item in
                    VStack(spacing: 0) {
                        Rectangle().fill(Theme.onFieldLine).frame(height: 1)
                        OverviewQueueRow(item: item) { show(item) }
                    }
                    .motionTransition(Motion.item)
                }
            }
            .motion(Motion.standard, value: rows.map(\.id))
        }
    }

    /// "showing 2 of 10 more" when the rows are cut short; "3 more" under the current card; else "3 waiting".
    static func note(shown: Int, queued: Int, isCurrent: Bool) -> String {
        if shown < queued { return "showing \(shown) of \(queued)\(isCurrent ? " more" : "")" }
        return isCurrent ? "\(queued) more" : "\(queued) waiting"
    }
}

/// One queued card: its title on one line and how long it has waited, mono. Hover slides the title 6 pt.
struct OverviewQueueRow: View {
    var item: AttentionItem
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(item.title).font(Theme.font(14, .medium)).foregroundStyle(Theme.onField)
                    .lineLimit(1).truncationMode(.tail)
                    .offset(x: hovering ? 6 : 0)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(Fmt.duration(since: item.at)).font(Theme.mono(12)).foregroundStyle(Theme.onFieldMuted)
            }
            .padding(.vertical, 13)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .motion(Motion.standard, value: hovering)
        .help("Show this card")
        .accessibilityLabel("\(item.title), waiting \(Fmt.duration(since: item.at))")
        .accessibilityHint("Shows this card")
    }
}

/// The sidebar when nothing waits on you: a calm check and one line, so the column keeps its place.
/// Aqua redesign: paper, a dashed hairline card (radius 18), the check small in the ok colour. No aqua: nothing waits.
struct OverviewAllClear: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "checkmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.ok)
                .frame(width: 30, height: 30)
                .overlay(Circle().strokeBorder(Theme.line))
            Text("All clear").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
            Text("Nothing is waiting on you. New questions, plans and PRs to merge land here.")
                .font(Theme.font(13)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 260)
        }
        .padding(.vertical, 36).padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .accessibilityElement(children: .combine)
    }
}

/// A Workspace's heading over its Needs-you card and on its standup card: logo, name, "2 waiting". Click opens its
/// Workspace agent tab.
/// Aqua redesign: type only: the name 20 bold and tight on the first line, and the detail on its own second line
/// directly under it, muted and never truncated (it wraps if it must). The mock put both on one line, where the detail
/// was cut ("53m…"); the user corrected that. The logo is gone from the heading; the harness mark stays.
struct OverviewProjectHeader: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var detail: String

    var body: some View {
        Button { store.openWorkspaceAgentTab(workspace.id) } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(workspace.displayName).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                        .lineLimit(1)
                    // The harness its Workspace agent runs on (the heading opens that agent).
                    if let harness = store.agentState(workspace.id).harness { HarnessMark(harness: harness, size: 13) }
                    Spacer(minLength: 0)
                }
                Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Open \(workspace.displayName)")
    }
}

/// A standup's PR as a chip: merged purple, failing checks red, draft grey, else green. Click opens the PR.
/// Aqua redesign: a hairline mono chip ("#403"); the state colour is only its small dot. Hover inks the border.
struct StandupPRChip: View {
    var pr: StandupPr
    @Environment(AppStore.self) private var store

    var body: some View {
        let color: Color = pr.state == "merged" ? Theme.merged : pr.checks == "failing" ? Theme.destructive : pr.state == "draft" ? Theme.textFaint : Theme.ok
        // A `String`, so the number is not grouped ("#2,477") as an interpolated `LocalizedStringKey` would be.
        let label: String = pr.number.map { "#\($0)" } ?? "PR"
        Button {
            store.showPR(url: pr.url, workspaceId: nil, orchestratorId: nil)
        } label: {
            HoverWrap { hovering in
                HStack(spacing: 5) {
                    Circle().fill(color).frame(width: 6, height: 6)
                    Text(label).font(Theme.mono(11)).foregroundStyle(Theme.textStrong)
                }
                .padding(.horizontal, 7).frame(height: 20)
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(hovering ? Theme.ink : Theme.line))
                .contentShape(Rectangle())
                .motion(Motion.quick, value: hovering)
            }
        }
        .buttonStyle(.plain)
        .fixedSize()
        .contextMenu {
            if let u = URL(string: pr.url) { Button { NSWorkspace.shared.open(u) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") } }
        }
        .help("Open the pull request")
    }
}
