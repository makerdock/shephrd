import SwiftUI

/// The Overview page: the home screen, the first page of the pager, opened by the bar's pinned first tile
/// (`OverviewTile`, which keeps the "Needs you" count). One vertical page, the Mac's Overview at phone width: on top,
/// "Needs you" across every project, grouped under each project's icon (the inbox's own `InboxRow`s, the newest
/// `perProject` = 2 of each, "See all N" pushes that project's inbox; "See all" pushes every project's); below, the
/// agents' standups as a compact list, one `StandupListRow` per active agent (each Workspace agent and each live
/// Session), waiting on you first and then the most recent. Tap a row for its detail (Done / Doing / Blocked, PRs,
/// branch) and Open. No horizontal pager. Pull to refresh re-reads both; regenerated standups arrive live as SSE
/// `standups` events.
struct OverviewPage: View {
    @Environment(MobileStore.self) private var store
    @Binding var showAll: Bool
    @State private var expanded: Set<String> = []

    /// The pager's id for this page (next to the Workspace ids).
    static let id = "__overview__"
    static let perProject = 2

    var body: some View {
        let groups = InboxView.groups(store, only: nil)
        let cards = store.allStandups
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                header
                needsYou(groups)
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
            case .project(let id): InboxView(workspaceId: id, closable: false) { _ in }
            }
        }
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

    @ViewBuilder private func needsYou(_ groups: [InboxView.Group]) -> some View {
        let total = groups.reduce(0) { $0 + $1.items.count }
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
            if groups.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle").foregroundStyle(Theme.done)
                    Text("Nothing needs you right now.").font(.subheadline).foregroundStyle(Theme.text2)
                    Spacer()
                }
                .padding(14)
                .card(radius: Theme.Radius.group)
            } else {
                // The inbox's own grouping (InboxView.groups): the project with the newest item first.
                ForEach(groups, id: \.workspace.id) { g in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            ProjectIcon(name: g.workspace.displayName, imageURL: g.workspace.logoURL, ground: g.workspace.logo?.ground, size: 22)
                            SectionHeader(title: g.workspace.displayName, count: g.items.count)
                        }
                        VStack(spacing: 0) {
                            ForEach(Array(g.items.prefix(Self.perProject).enumerated()), id: \.element.id) { i, item in
                                if i > 0 { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                                InboxRow(item: item, session: store.sessionName(item)) {
                                    store.jump(to: item)
                                } onReply: {
                                    store.reply(to: item)
                                }
                            }
                            if g.items.count > Self.perProject {
                                Rectangle().fill(Theme.line).frame(height: Theme.hairline)
                                NavigationLink(value: OverviewRoute.project(g.workspace.id)) {
                                    HStack {
                                        Text("See all \(g.items.count)").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.accent)
                                        Spacer()
                                        Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text3)
                                    }
                                    .padding(.horizontal, 14).frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .card(radius: Theme.Radius.group)
                    }
                }
            }
        }
        .padding(.horizontal, Theme.Space.margin)
    }

    // MARK: Standups

    @ViewBuilder private func standups(_ cards: [Standup]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                SectionHeader(title: "Standups", count: cards.count)
                if store.loadingStandups { ProgressView().controlSize(.mini) }
                Spacer()
            }
            if cards.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active agents right now.")
                    .font(.subheadline).foregroundStyle(Theme.text2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .card(radius: Theme.Radius.group)
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(cards.enumerated()), id: \.element.id) { i, s in
                        if i > 0 { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                        StandupListRow(standup: s, workspace: store.workspace(s.workspaceId), expanded: expanded.contains(s.id)) {
                            withAnimation(.snappy(duration: 0.22)) {
                                if expanded.contains(s.id) { expanded.remove(s.id) } else { expanded.insert(s.id) }
                            }
                        } onOpen: {
                            store.open(s)
                        }
                    }
                }
                .card(radius: Theme.Radius.group)
            }
        }
        .padding(.horizontal, Theme.Space.margin)
    }
}

enum OverviewRoute: Hashable {
    case needsYou
    /// One project's "Needs you" (a group's "See all N").
    case project(String)
}

/// One agent's standup as a list row: project icon, the Session name (or "Workspace agent") with its status dot, what it
/// is doing in one line, and how long ago it was active. Tap to open the detail: Done since last standup, Doing now,
/// Blocked / needs you, PR pills, branch, and Open (its Session in Todo, or the Workspace agent's Chat).
struct StandupListRow: View {
    let standup: Standup
    let workspace: Workspace?
    let expanded: Bool
    var toggle: () -> Void
    var onOpen: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 12) {
                ProjectIcon(name: workspace?.displayName ?? standup.workspaceId, imageURL: workspace?.logoURL, ground: workspace?.logo?.ground, size: 30)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(standup.name).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                        Circle().fill(statusColor).frame(width: 7, height: 7)
                            .accessibilityLabel(statusText)
                        Spacer(minLength: 6)
                        Text(Date(timeIntervalSince1970: standup.lastActiveAt / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                            .font(.caption).foregroundStyle(Theme.text3).lineLimit(1)
                    }
                    Text(standup.needsYou ? (standup.blocked ?? standup.doing) : standup.doing)
                        .font(.footnote).foregroundStyle(standup.needsYou ? Theme.needs : Theme.text2)
                        .lineLimit(expanded ? 3 : 1)
                }
            }
            if expanded { detail.transition(.opacity) }
        }
        .padding(.vertical, 12).padding(.horizontal, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
        .accessibilityElement(children: expanded ? .contain : .combine)
        .accessibilityHint(expanded ? "Hides the standup" : "Shows the standup")
        .accessibilityAction(named: "Open", onOpen)
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: 12) {
            section("Done since last standup", lines: standup.done, empty: "Nothing finished yet")
            if standup.needsYou { section("Doing now", lines: [standup.doing], empty: "") }
            if let b = standup.blocked, !standup.needsYou {
                section("Blocked / needs you", lines: [b], empty: "", tint: Theme.needs)
            }
            HStack(spacing: 6) {
                ForEach(standup.prs.prefix(3), id: \.url) { pr in
                    if let n = pr.number { PRPill(number: n, state: Self.prState(pr.state)) }
                }
                if let branch = standup.branch {
                    Text(branch).font(.caption2.monospaced()).foregroundStyle(Theme.text3).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                Button("Open", action: onOpen).buttonStyle(CapsuleButtonStyle(filled: true, height: 32))
            }
        }
        .padding(.leading, 42)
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

    private var statusText: String {
        if standup.needsYou { return "Needs you" }
        switch standup.status {
        case "working", "starting": return "Working"
        case "blocked", "waiting": return "Waiting"
        case "error": return "Error"
        case "done": return "Done"
        default: return "Idle"
        }
    }

    private var statusColor: Color {
        if standup.needsYou { return Theme.needs }
        switch standup.status {
        case "working", "starting": return Theme.working
        case "blocked", "waiting": return Theme.needs
        case "error": return Theme.destructive
        case "done": return Theme.done
        default: return Theme.idle
        }
    }

    @ViewBuilder private func section(_ title: String, lines: [String], empty: String, tint: Color = Theme.text) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(Theme.text3).tracking(0.5)
            if lines.isEmpty {
                Text(empty).font(.footnote).foregroundStyle(Theme.text2)
            } else {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if lines.count > 1 { Text("•").foregroundStyle(Theme.text3) }
                        Text(line).font(.footnote).foregroundStyle(tint).lineLimit(3).fixedSize(horizontal: false, vertical: true)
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
