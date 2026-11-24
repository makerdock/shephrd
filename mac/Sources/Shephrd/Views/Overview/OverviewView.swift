import AppKit
import SwiftUI

/// The Overview page (the sidebar's "Overview"): "Needs you" across every Workspace on top (compact rows, "See all"
/// past `compactCount`), then the agents' standups in a horizontally scrolling row — one card per active agent,
/// paged with the arrow buttons or ←/→. Click a row or card to open its Session's tab (or the Workspace agent's).
struct OverviewView: View {
    @Environment(AppStore.self) private var store
    @State private var showAll = false
    @State private var page: String?
    @FocusState private var focused: Bool

    static let compactCount = 5
    static let cardWidth: CGFloat = 320

    var body: some View {
        let items = store.overviewNeedsYou
        let cards = store.allStandups
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                needsYou(items)
                standups(cards)
            }
            .padding(.horizontal, 28)
            .padding(.vertical, 24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollIndicators(.automatic)
        .background(Theme.surface)
        .task { await store.loadStandups() }
    }

    // MARK: Needs you

    @ViewBuilder private func needsYou(_ items: [AttentionItem]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Needs you").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                if !items.isEmpty { AttentionBadge(count: items.count) }
                Spacer()
                if items.count > Self.compactCount {
                    Button(showAll ? "Show fewer" : "See all \(items.count)") { showAll.toggle() }
                        .buttonStyle(.plain).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                }
            }
            if items.isEmpty {
                Text("Nothing is waiting on you.").font(Theme.font(13)).foregroundStyle(Theme.text)
                    .padding(.vertical, 6)
            } else {
                VStack(spacing: 0) {
                    let shown = showAll ? items : Array(items.prefix(Self.compactCount))
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, item in
                        if i > 0 { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
                        OverviewNeedsYouRow(item: item)
                    }
                }
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
            }
        }
    }

    // MARK: Standups

    @ViewBuilder private func standups(_ cards: [Standup]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Standups").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(cards.count)").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                if store.loadingStandups { Spinner(size: 11) }
                Spacer()
                Button { Task { await store.loadStandups() } } label: {
                    Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                }
                .buttonStyle(.plain).help("Refresh the standups")
                pageButton("chevron.left", by: -1, cards: cards)
                pageButton("chevron.right", by: 1, cards: cards)
            }
            if cards.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active agents right now.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).padding(.vertical, 6)
            } else {
                ScrollView(.horizontal) {
                    LazyHStack(alignment: .top, spacing: 14) {
                        ForEach(cards) { s in
                            StandupCard(standup: s, workspace: store.workspaces.first { $0.id == s.workspaceId })
                                .frame(width: Self.cardWidth)
                                .id(s.id)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(.bottom, 6)
                }
                .scrollTargetBehavior(.viewAligned)
                .scrollPosition(id: $page)
                .scrollIndicators(.visible)
                .focusable()
                .focused($focused)
                .focusEffectDisabled()
                .onKeyPress(.leftArrow) { step(-1, cards); return .handled }
                .onKeyPress(.rightArrow) { step(1, cards); return .handled }
            }
        }
    }

    private func pageButton(_ system: String, by: Int, cards: [Standup]) -> some View {
        Button { step(by, cards) } label: {
            Image(systemName: system).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text)
                .frame(width: 24, height: 22)
                .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
        }
        .buttonStyle(.plain)
        .disabled(cards.count < 2)
        .help(by < 0 ? "Previous standup (←)" : "Next standup (→)")
    }

    private func step(_ by: Int, _ cards: [Standup]) {
        let ids = cards.map(\.id)
        guard !ids.isEmpty else { return }
        let i = page.flatMap { ids.firstIndex(of: $0) } ?? 0
        let next = min(max(0, i + by), ids.count - 1)
        withAnimation(.easeOut(duration: 0.2)) { page = ids[next] }
    }
}

/// One compact "Needs you" row: kind glyph, Workspace · Session, the question or PR, age. Click opens it.
struct OverviewNeedsYouRow: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem

    var body: some View {
        Button { store.openOverviewItem(item) } label: {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 11, weight: .semibold)).foregroundStyle(color).frame(width: 16)
                Text(where_).font(Theme.font(12, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                    .frame(width: 190, alignment: .leading)
                Text(title).font(Theme.font(13)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
                if let n = item.pr?.number { Pill(text: "#\(n)", size: 11) }
                Spacer(minLength: 8)
                Text(Fmt.ago(item.at)).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
    }

    private var where_: String {
        let ws = store.workspaces.first { $0.id == item.workspaceId }?.displayName ?? ""
        let session = item.orchestratorId.flatMap(store.orchestrator).map(\.displayName) ?? "Workspace agent"
        return ws.isEmpty ? session : "\(ws) · \(session)"
    }

    private var title: String { item.kind == .blocked ? store.question(of: item) : item.title }

    private var icon: String {
        switch item.kind {
        case .approval: return "hand.raised.fill"
        case .blocked: return "exclamationmark.bubble.fill"
        case .pr: return "arrow.triangle.pull"
        case .done: return "questionmark.bubble.fill"
        case .plan, .ops, .answer: return NeedsYouCard.outcomeSymbol(item.kind)
        case .unknown: return "circle.fill"
        }
    }

    private var color: Color { item.kind == .pr || item.kind == .plan ? Theme.accent : item.kind == .answer ? Theme.ok : Theme.warning }
}

/// One agent's standup: who (Workspace · Session chip, branch), status and last active, then Done / Doing / Blocked,
/// and its PR chips. Click opens the Session's tab (or the Workspace agent's).
struct StandupCard: View {
    @Environment(AppStore.self) private var store
    var standup: Standup
    var workspace: Workspace?

    var body: some View {
        Button { store.openStandup(standup) } label: {
            VStack(alignment: .leading, spacing: 12) {
                header
                section("Done since last standup", lines: standup.done, empty: "Nothing finished yet")
                section("Doing now", lines: [standup.doing], empty: "")
                if let b = standup.blocked {
                    section("Blocked / needs you", lines: [b], empty: "", tint: Theme.warning)
                }
                if !standup.prs.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(standup.prs, id: \.url) { pr in prChip(pr) }
                    }
                }
                Spacer(minLength: 0)
                footer
            }
            .padding(14)
            .frame(maxWidth: .infinity, minHeight: 260, alignment: .topLeading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.canvas))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(standup.needsYou ? Theme.warning.opacity(0.5) : Theme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(standup.orchestratorId == nil ? "Open the Workspace agent" : "Open \(standup.name)")
    }

    private var header: some View {
        HStack(spacing: 8) {
            // The Workspace's logo (or its monogram), as in the sidebar.
            if let workspace {
                WorkspaceLogoView(workspace: workspace, size: 20)
            } else {
                RoundedRectangle(cornerRadius: 5).fill(Theme.ink5).frame(width: 20, height: 20)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(workspace?.displayName ?? standup.workspaceId).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: 6) {
                    Pill(text: standup.name, fill: standup.isWorkspaceAgent ? Theme.accent.opacity(0.18) : Theme.ink3, size: 11.5)
                    if let b = standup.branch { Text(b).font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.middle) }
                }
            }
            Spacer(minLength: 4)
            statusLabel
        }
    }

    private var statusLabel: some View {
        let (text, color): (String, Color) = {
            if standup.needsYou { return ("Needs you", Theme.warning) }
            switch standup.status {
            case "working", "starting": return ("Working", Theme.accent)
            case "blocked", "waiting": return ("Waiting", Theme.warning)
            case "error": return ("Error", Theme.destructive)
            case "done": return ("Done", Theme.ok)
            default: return ("Idle", Theme.textFaint)
            }
        }()
        return HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(text).font(Theme.font(11.5, .medium)).foregroundStyle(color)
        }
    }

    @ViewBuilder private func section(_ title: String, lines: [String], empty: String, tint: Color = Theme.textStrong) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title.uppercased()).font(Theme.font(10, .semibold)).foregroundStyle(Theme.textFaint).tracking(0.4)
            if lines.isEmpty {
                Text(empty).font(Theme.font(12.5)).foregroundStyle(Theme.text)
            } else {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if lines.count > 1 { Text("•").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint) }
                        Text(line).font(Theme.font(12.5)).foregroundStyle(tint).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private func prChip(_ pr: StandupPr) -> some View {
        let color: Color = pr.state == "merged" ? Theme.merged : pr.checks == "failing" ? Theme.destructive : pr.state == "draft" ? Theme.textFaint : Theme.ok
        return Button {
            if let u = URL(string: pr.url) { NSWorkspace.shared.open(u) }
        } label: {
            Pill(text: pr.number.map { "#\($0)" } ?? "PR", fill: color.opacity(0.15), color: color, size: 11) {
                Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull").font(.system(size: 9)).foregroundStyle(color)
            }
        }
        .buttonStyle(.plain)
        .help("Open the pull request")
    }

    private var footer: some View {
        HStack(spacing: 6) {
            Text("Active \(Fmt.ago(standup.lastActiveAt))").font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            Spacer()
            if standup.source == "facts" {
                Text("From facts").font(Theme.font(10.5)).foregroundStyle(Theme.textFaint)
                    .help("The summary model didn't answer; this card is built from the agent's facts")
            }
        }
    }
}
