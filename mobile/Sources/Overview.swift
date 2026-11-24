import SwiftUI

/// The Overview page: the home screen, the first page of the pager, opened by the bar's pinned first tile
/// (`OverviewTile`, which keeps the "Needs you" count). On top, "Needs you" across every project (PR #10's rows and
/// jump-to: Open / Reply), compact with "See all"; below, the agents' standups as paged cards with a page indicator,
/// one per active agent (each Workspace agent and each live Session). Tap a card to open its Session (or the Workspace
/// agent's Chat). Pull to refresh re-reads both; regenerated cards arrive live as SSE `standups` events.
struct OverviewPage: View {
    @Environment(MobileStore.self) private var store
    @Binding var showAll: Bool

    /// The pager's id for this page (next to the Workspace ids).
    static let id = "__overview__"
    static let compactCount = 3

    var body: some View {
        let items = store.allNeedsYou
        let cards = store.allStandups
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                header
                needsYou(items)
                standups(cards)
            }
            .padding(.vertical, 12)
        }
        .background(Theme.bg)
        .refreshable { await store.refreshOverview() }
        .task { await store.loadStandups() }
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(for: OverviewRoute.self) { route in
            switch route {
            case .needsYou: InboxView(workspaceId: nil, closable: false) { _ in }
            }
        }
    }

    private var header: some View {
        HStack(alignment: .center) {
            LiveBadge(live: store.live)
            Spacer()
            VStack(spacing: 2) {
                Text("Overview").font(.headline).foregroundStyle(Theme.text)
                Text(Self.subtitle(store)).font(.caption).foregroundStyle(Theme.text2)
            }
            Spacer()
            ConnectionMenu(showAll: $showAll)
        }
        .padding(.horizontal, Theme.Space.margin)
    }

    static func subtitle(_ store: MobileStore) -> String {
        let n = store.workspaces.count
        let agents = store.allStandups.count
        return "\(n) \(n == 1 ? "project" : "projects") · \(agents) active \(agents == 1 ? "agent" : "agents")"
    }

    // MARK: Needs you

    @ViewBuilder private func needsYou(_ items: [AttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                SectionHeader(title: "Needs you", count: items.count)
                Spacer()
                if items.count > Self.compactCount {
                    NavigationLink(value: OverviewRoute.needsYou) {
                        Text("See all").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.accent)
                    }
                }
            }
            if items.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle").foregroundStyle(Theme.done)
                    Text("Nothing needs you right now.").font(.subheadline).foregroundStyle(Theme.text2)
                    Spacer()
                }
                .padding(14)
                .card(radius: Theme.Radius.group)
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(items.prefix(Self.compactCount).enumerated()), id: \.element.id) { i, item in
                        if i > 0 { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                        InboxRow(item: item, session: Self.where_(store, item)) {
                            store.jump(to: item)
                        } onReply: {
                            store.reply(to: item)
                        }
                    }
                }
                .card(radius: Theme.Radius.group)
            }
        }
        .padding(.horizontal, Theme.Space.margin)
    }

    /// The row's chip: "Project · Session" (or "Project · Workspace agent"), since the rows mix projects.
    static func where_(_ store: MobileStore, _ item: AttentionItem) -> String {
        let project = store.workspace(item.workspaceId)?.displayName ?? ""
        let who = store.sessionName(item) ?? "Workspace agent"
        return project.isEmpty ? who : "\(project) · \(who)"
    }

    // MARK: Standups

    @ViewBuilder private func standups(_ cards: [Standup]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                SectionHeader(title: "Standups", count: cards.count)
                if store.loadingStandups { ProgressView().controlSize(.mini) }
                Spacer()
            }
            .padding(.horizontal, Theme.Space.margin)
            if cards.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active agents right now.")
                    .font(.subheadline).foregroundStyle(Theme.text2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .card(radius: Theme.Radius.group)
                    .padding(.horizontal, Theme.Space.margin)
            } else {
                StandupPager(cards: cards)
            }
        }
    }
}

enum OverviewRoute: Hashable {
    case needsYou
}

/// The standups as paged cards (one per screen width, the next one peeking) with a page indicator under them.
struct StandupPager: View {
    @Environment(MobileStore.self) private var store
    let cards: [Standup]
    @State private var page: String?

    var body: some View {
        VStack(spacing: 10) {
            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: 10) {
                    ForEach(cards) { s in
                        StandupCardView(standup: s, workspace: store.workspace(s.workspaceId))
                            .containerRelativeFrame(.horizontal) { w, _ in w - 2 * Theme.Space.margin }
                            .onTapGesture { store.open(s) }
                            .id(s.id)
                    }
                }
                .scrollTargetLayout()
            }
            .contentMargins(.horizontal, Theme.Space.margin, for: .scrollContent)
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $page)
            .scrollIndicators(.hidden)
            PageDots(count: cards.count, index: cards.firstIndex { $0.id == page } ?? 0)
        }
    }
}

/// "● ○ ○": which card is showing. Past 12 cards it shows "3 of 20" instead.
struct PageDots: View {
    let count: Int
    let index: Int

    var body: some View {
        Group {
            if count > 12 {
                Text("\(index + 1) of \(count)").font(.caption.monospacedDigit()).foregroundStyle(Theme.text3)
            } else if count > 1 {
                HStack(spacing: 6) {
                    ForEach(0..<count, id: \.self) { i in
                        Circle().fill(i == index ? Theme.text : Theme.text3.opacity(0.5)).frame(width: 6, height: 6)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement()
        .accessibilityLabel("Standup \(index + 1) of \(count)")
    }
}

/// One agent's standup: project logo + Session chip, status, then Done / Doing / Blocked, PR chips and last active.
struct StandupCardView: View {
    let standup: Standup
    let workspace: Workspace?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                ProjectIcon(name: workspace?.displayName ?? standup.workspaceId, imageURL: workspace?.logoURL, ground: workspace?.logo?.ground, size: 32)
                VStack(alignment: .leading, spacing: 3) {
                    Text(workspace?.displayName ?? standup.workspaceId).font(.caption).foregroundStyle(Theme.text2).lineLimit(1)
                    Pill(text: standup.name, color: standup.isWorkspaceAgent ? Theme.accent : Theme.working,
                         systemImage: standup.isWorkspaceAgent ? "person.crop.circle" : nil)
                }
                Spacer(minLength: 8)
                status
            }
            section("Done since last standup", lines: standup.done, empty: "Nothing finished yet")
            section("Doing now", lines: [standup.doing], empty: "")
            if let b = standup.blocked {
                section("Blocked / needs you", lines: [b], empty: "", tint: Theme.needs)
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                ForEach(standup.prs.prefix(3), id: \.url) { pr in
                    if let n = pr.number { PRPill(number: n, state: Self.prState(pr.state)) }
                }
                Spacer(minLength: 4)
                Text(Date(timeIntervalSince1970: standup.lastActiveAt / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    .font(.caption).foregroundStyle(Theme.text3)
            }
            if let branch = standup.branch {
                Text(branch).font(.caption2.monospaced()).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, minHeight: 300, alignment: .topLeading)
        .card()
        .overlay {
            if standup.needsYou {
                RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous).strokeBorder(Theme.needs.opacity(0.45), lineWidth: 1)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint(standup.isWorkspaceAgent ? "Opens the Workspace agent's chat" : "Opens \(standup.name)")
    }

    /// A GitHub PR state (`open`, `draft`, `merged`, `closed`) as the plan's `PRState` the pill reads (open → review).
    static func prState(_ s: String?) -> PRState {
        switch s {
        case "merged": return .merged
        case "closed": return .closed
        case "draft": return .draft
        default: return .review
        }
    }

    private var status: some View {
        let (text, color): (String, Color) = {
            if standup.needsYou { return ("Needs you", Theme.needs) }
            switch standup.status {
            case "working", "starting": return ("Working", Theme.working)
            case "blocked", "waiting": return ("Waiting", Theme.needs)
            case "error": return ("Error", Theme.destructive)
            case "done": return ("Done", Theme.done)
            default: return ("Idle", Theme.idle)
            }
        }()
        return HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text).font(.caption.weight(.semibold)).foregroundStyle(color)
        }
    }

    @ViewBuilder private func section(_ title: String, lines: [String], empty: String, tint: Color = Theme.text) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(Theme.text3).tracking(0.5)
            if lines.isEmpty {
                Text(empty).font(.subheadline).foregroundStyle(Theme.text2)
            } else {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if lines.count > 1 { Text("•").foregroundStyle(Theme.text3) }
                        Text(line).font(.subheadline).foregroundStyle(tint).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }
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
