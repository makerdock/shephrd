import SwiftUI

/// The Overview page: the home screen, the first page of the pager, opened by the bar's pinned first tile
/// (`OverviewTile`, which keeps the "Needs you" count). One vertical page, the Mac's Overview at phone width: on top,
/// "Needs you" across every project, grouped under each project's icon (the inbox's own `InboxRow`s, the newest
/// `perProject` = 2 of each, "See all N" pushes that project's inbox; "See all" pushes every project's); below, one
/// standup per project (`ProjectStandupCard`: the project's rolled-up Done / Doing / Needs you / Next, written about the
/// project as a whole), projects waiting on you first and then the most recent, in the Mac's masonry grid (one column
/// in portrait, two in landscape). Tap a card to call its Workspace agent (`CallScreen`; its Chat opens the project). Between the two, the Slack section
/// (`SlackSummarySection`: DMs, mentions, threads and busy channels since midnight or 12 hours ago, newest first). No
/// horizontal pager. Pull to refresh re-reads both; regenerated standups arrive live as SSE `standups` events.
/// Since the swipeable cards: "Needs you" is one `NeedsYouDeck` of the Mac's cards across every project (each card
/// names its project), not the per-project rows above; "See all" still lists them by project.
struct OverviewPage: View {
    @Environment(\.openJump) private var openJump
    @Environment(MobileStore.self) private var store
    @Binding var showAll: Bool
    /// A tapped notification's card (`CardFocus`, from `ProjectsHome`): the deck swipes to it and outlines it, or
    /// "Already handled" shows when it's gone.
    var focus: CardFocus? = nil
    @State private var handled = false
    /// The standup whose card was tapped: a voice call with its Workspace's agent (`CallScreen`, full screen).
    @State private var calling: CallController?
    /// Where the call screen's "Open chat" goes once the cover is down.
    @State private var chatAfterCall: Standup?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Supervisor (the Needs-you deck above a chat with it, SupervisorOverview.swift) or Standup (today's page, as before).
    @State private var segment = OverviewSegment.launch

    /// The pager's id for this page (next to the Workspace ids).
    static let id = "__overview__"
    /// Standups go two columns only when each card gets at least this much: never on a portrait phone.
    static let standupMinWidth: CGFloat = 320

    var body: some View {
        let groups = InboxView.groups(store, only: nil)
        let cards = store.allStandups
        VStack(spacing: 12) {
            header
            OverviewSwitch(segment: $segment)
            switch segment {
            case .supervisor: SupervisorSegment(focus: focus)
            case .standup: standupPage(groups: groups, cards: cards)
            }
        }
        .padding(.top, 12)
        .background(Theme.bg)
        .overlay(alignment: .top) {
            if handled {
                Label("Already handled", systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .background(Theme.surface2, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.line, lineWidth: Theme.hairline))
                    .padding(.top, 8)
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        // The tapped notification's card is gone (decided on the Mac, or by another reply): say so for a moment.
        .task(id: focus?.token) {
            guard let focus, focus.cardId == nil else { return }
            withAnimation(.snappy) { handled = true }
            AccessibilityNotification.Announcement("Already handled").post()
            try? await Task.sleep(for: .seconds(2.5))
            withAnimation(.easeOut) { handled = false }
        }
        .task { await store.loadStandups() }
        .fullScreenCover(item: $calling, onDismiss: {
            if let s = chatAfterCall { chatAfterCall = nil; store.open(s) }
        }) { controller in
            CallScreen(controller: controller,
                       onOpenChat: {
                           chatAfterCall = store.allStandups.first { $0.workspaceId == controller.workspaceId }
                           calling = nil
                       },
                       onClose: { calling = nil })
        }
        .task { await store.loadSlackSummary() }
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(for: OverviewRoute.self) { route in
            switch route {
            case .needsYou: InboxView(workspaceId: nil, closable: false) { _ in }
            case .project(let id): InboxView(workspaceId: id, closable: false) { _ in }
            case .ideas: IdeasList()
            case .idea(let id): IdeaPage(ideaId: id)
            }
        }
    }

    /// Today's page, unchanged: Needs you, the Slack section and one standup per project, pulled down to refresh.
    private func standupPage(groups: [InboxView.Group], cards: [Standup]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                // The Mac overloaded or paused (the load guard): a banner, nothing when it is fine (LoadBanner.swift).
                LoadBanner()
                // Ideas, below the Overview as on the Mac's sidebar (IdeasList.swift).
                IdeasEntryRow()
                needsYou(groups)
                // Your Slack since midnight or 12 hours ago, newest first (SlackSummaryCard.swift).
                SlackSummarySection()
                standups(cards)
            }
            .padding(.vertical, 12)
        }
        .background(Theme.bg)
        .refreshable { await store.refreshOverview() }
    }

    private var header: some View {
        HStack(alignment: .center) {
            LiveBadge(live: store.live)
            Spacer()
            VStack(spacing: 2) {
                Text("Overview").font(.headline).foregroundStyle(Theme.text)
                // The active server's name (the Servers menu switches it).
                if let server = store.connection?.displayName {
                    Text(server).font(.caption.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                }
                Text(Self.subtitle(store)).font(.caption).foregroundStyle(Theme.text2)
            }
            Spacer()
            // Jump to… (⌘K on a keyboard): search every project, Session and idea.
            if let openJump {
                Button(action: openJump) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        .frame(width: 36, height: 36)
                        .background(Theme.surface2, in: Circle())
                }
                .accessibilityLabel("Jump to")
            }
            ConnectionMenu(showAll: $showAll)
        }
        .padding(.horizontal, Theme.Space.margin)
    }

    static func subtitle(_ store: MobileStore) -> String {
        let n = store.workspaces.count
        let agents = store.allStandups.reduce(0) { $0 + $1.agents }
        return "\(n) \(n == 1 ? "project" : "projects") · \(agents) active \(agents == 1 ? "agent" : "agents")"
    }

    // MARK: Needs you

    @ViewBuilder private func needsYou(_ groups: [InboxView.Group]) -> some View {
        // The idea checklist's cards (#90) join the deck after the projects' (and "See all" lists them as "Ideas").
        let ideaCards = store.ideaCards
        // And the Supervisor's own (T9), first: they are its questions to you.
        let supervisorCards = store.supervisorCards
        let total = groups.reduce(0) { $0 + $1.items.count } + ideaCards.count + supervisorCards.count
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                SectionHeader(title: "Needs you", count: total)
                Spacer()
                if total > 0 {
                    NavigationLink(value: OverviewRoute.needsYou) {
                        Text("See all").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.accent)
                    }
                }
            }
            if groups.isEmpty && ideaCards.isEmpty && supervisorCards.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle").foregroundStyle(Theme.done)
                    Text("Nothing needs you right now.").font(.subheadline).foregroundStyle(Theme.text2)
                    Spacer()
                }
                .padding(14)
                .card(radius: Theme.Radius.group)
            } else {
                // The inbox's own grouping (InboxView.groups): the project with the newest item first.
                // One deck of the Mac's cards across every project, each card naming its project; "See all" lists them
                // by project.
                NeedsYouDeck(items: supervisorCards + groups.flatMap(\.items) + ideaCards, showsProject: true, focusId: focus?.cardId)
            }
            // Cards an agent is fixing (RecoveryViews.swift).
            RecoveringSection(showsProject: true)
            // Snoozed cards across every project, folded (SnoozeViews.swift).
            SnoozedSection(showsProject: true)
            // Cards that cleared themselves (merged PRs, ended requests), folded (ClearedViews.swift).
            ClearedSection(showsProject: true)
        }
        .padding(.horizontal, Theme.Space.margin)
    }

    // MARK: Standups

    private func call(_ s: Standup) {
        calling = CallController(workspaceId: s.workspaceId, workspaceName: store.workspace(s.workspaceId)?.displayName ?? s.workspaceId,
                                 client: store.client)
    }

    @ViewBuilder private func standups(_ cards: [Standup]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                SectionHeader(title: "Standups", count: cards.count)
                if store.loadingStandups { ProgressView().controlSize(.mini) }
                Spacer()
            }
            if cards.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active projects right now.")
                    .font(.subheadline).foregroundStyle(Theme.text2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .card(radius: Theme.Radius.group)
            } else {
                // The Mac's masonry grid (`MasonryLayout`, shared): one column on a portrait phone, where two would cramp
                // the cards; two in landscape or on a wide screen, each card at its natural height in the shorter column.
                MasonryLayout(minColumnWidth: Self.standupMinWidth, maxColumns: 2, spacing: Theme.Space.m, rowSpacing: Theme.Space.m) {
                    ForEach(cards) { s in
                        // Tap: a voice call with the project's Workspace agent; the call screen's Chat opens the chat
                        // (what the tap did before: `store.open(s)`).
                        ProjectStandupCard(standup: s, workspace: store.workspace(s.workspaceId), tapHint: "Calls the Workspace agent of") { call(s) }
                    }
                }
            }
        }
        .padding(.horizontal, Theme.Space.margin)
    }
}

enum OverviewRoute: Hashable {
    case needsYou
    /// One project's "Needs you" (a group's "See all N").
    case project(String)
    /// Every idea (IdeasList.swift), and one idea's page (IdeaPage.swift).
    case ideas
    case idea(String)
}

/// The bar's first tile, pinned left of the projects: opens the Overview, with the total "Needs you" count.
struct OverviewTile: View {
    let count: Int
    let selected: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: selected ? "square.grid.2x2.fill" : "square.grid.2x2")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(selected ? Theme.text : Theme.text2)
                    .frame(width: 44, height: 44)
                    .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(selected ? Theme.accent : .clear, lineWidth: 2)
                            .padding(-4)
                    }
                    .overlay(alignment: .topTrailing) { if count > 0 { CountBadge(count: count).offset(x: 8, y: -6) } }
                Text("Overview").font(.caption.weight(selected ? .semibold : .regular)).foregroundStyle(selected ? Theme.text : Theme.text2).lineLimit(1)
            }
            .padding(.top, 4)
            .frame(width: 76)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? "Overview, \(count) need you" : "Overview, nothing waiting")
    }
}
