import AppKit
import SwiftUI

/// The Overview page (the sidebar's "Overview"), one vertical page: "Needs you" across every Workspace on top, then the
/// agents' standups as a compact list. Needs you is the right panel's own card (`NeedsYouView`: one paged card per
/// Workspace, the same buttons), grouped under each Workspace's logo and name in an adaptive grid. Standups are one
/// row per active agent (`StandupRow`: logo, Session chip, one-line status, PRs, status, last active), waiting on you
/// first and then the most recent; click a row to open its detail (Done / Doing / Blocked, branch), ↗ opens its tab.
/// No horizontal carousel (it replaced the PR #15 card strip, docs/screens/overview/).
struct OverviewView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    /// Standup rows that are open, by `Standup.id`. `--render-overview` starts one open.
    @State private var expanded: Set<String>

    /// A Needs-you card is never narrower than this, so it lays out as it does in the right panel.
    static let cardMinWidth: CGFloat = 320

    init(expanded: Set<String> = []) {
        _expanded = State(initialValue: expanded)
    }

    var body: some View {
        let content = VStack(alignment: .leading, spacing: 30) {
            needsYou(store.overviewNeedsYouGroups)
            standups(store.allStandups)
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        Group {
            // ImageRenderer can't draw an NSScrollView: the snapshot draws the page whole.
            if snapshot { content } else { ScrollView { content }.scrollIndicators(.automatic) }
        }
        .background(Theme.surface)
        .task { await store.loadStandups() }
        .onChange(of: store.replyTo) { old, new in
            // The card's summary starts a reply in that Workspace agent's chat: go there, so the composer is in view.
            if let ws = new.keys.first(where: { new[$0] != nil && new[$0] != old[$0] }) { store.openWorkspaceAgentTab(ws) }
        }
    }

    // MARK: Needs you

    @ViewBuilder private func needsYou(_ groups: [OverviewNeedsYouGroup]) -> some View {
        let total = groups.reduce(0) { $0 + $1.count }
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text("Needs you").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                if total > 0 { AttentionBadge(count: total) }
                Spacer()
            }
            if groups.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle").font(.system(size: 12)).foregroundStyle(Theme.ok.opacity(0.8))
                    Text("Nothing is waiting on you.").font(Theme.font(13)).foregroundStyle(Theme.text)
                    Spacer()
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.ink1))
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: Self.cardMinWidth), spacing: 18, alignment: .top)],
                          alignment: .leading, spacing: 22) {
                    ForEach(groups) { g in
                        VStack(alignment: .leading, spacing: 8) {
                            OverviewProjectHeader(workspace: g.workspace, detail: "\(g.count) waiting")
                            NeedsYouView(workspace: g.workspace)
                        }
                    }
                }
            }
        }
    }

    // MARK: Standups

    @ViewBuilder private func standups(_ list: [Standup]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text("Standups").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(list.count)").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                if store.loadingStandups { Spinner(size: 11) }
                Spacer()
                Button { Task { await store.loadStandups() } } label: {
                    Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                        .frame(width: 22, height: 22).contentShape(Rectangle())
                }
                .buttonStyle(.plain).help("Refresh the standups")
            }
            if list.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active agents right now.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).padding(.vertical, 6)
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(list.enumerated()), id: \.element.id) { i, s in
                        if i > 0 { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
                        StandupRow(standup: s, workspace: store.workspaces.first { $0.id == s.workspaceId },
                                   expanded: expanded.contains(s.id)) {
                            withAnimation(.easeOut(duration: 0.18)) {
                                if expanded.contains(s.id) { expanded.remove(s.id) } else { expanded.insert(s.id) }
                            }
                        }
                    }
                }
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
            }
        }
    }
}

/// A Workspace's heading over its Needs-you card: logo, name, "2 waiting". Click opens its Workspace agent tab.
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

/// One agent's standup as a compact row: Workspace logo, Session chip (accent for the Workspace agent), what it is
/// doing in one line, PR chips, status, last active, ↗ (opens its tab). Click the row to show the detail: Done since
/// last standup, Doing now, Blocked / needs you, branch, and "From facts" when `source == "facts"`.
struct StandupRow: View {
    @Environment(AppStore.self) private var store
    var standup: Standup
    var workspace: Workspace?
    var expanded: Bool
    var toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) { summary.contentShape(Rectangle()) }
                .buttonStyle(RowButtonStyle())
                .help(expanded ? "Hide the standup" : "Show the standup")
            if expanded { detail.transition(.opacity) }
        }
        .background(expanded ? Theme.ink1 : .clear)
    }

    private var summary: some View {
        HStack(spacing: 10) {
            Image(systemName: "chevron.right").font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Theme.textFaint)
                .rotationEffect(.degrees(expanded ? 90 : 0)).frame(width: 10)
            Group {
                if let workspace {
                    WorkspaceLogoView(workspace: workspace, size: 18)
                } else {
                    RoundedRectangle(cornerRadius: 5).fill(Theme.ink5).frame(width: 18, height: 18)
                }
            }
            .help(workspace?.displayName ?? standup.workspaceId)
            Pill(text: standup.name, fill: standup.isWorkspaceAgent ? Theme.accent.opacity(0.18) : Theme.ink3, size: 11.5)
                .fixedSize()
            Text(standup.doing).font(Theme.font(13)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(standup.prs.prefix(3), id: \.url) { pr in StandupPRChip(pr: pr) }
            StandupStatusLabel(standup: standup).frame(width: 82, alignment: .leading)
            Text(Fmt.duration(since: standup.lastActiveAt)).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).monospacedDigit()
                .frame(width: 30, alignment: .trailing)
                .help("Active \(Fmt.ago(standup.lastActiveAt))")
            Button { store.openStandup(standup) } label: {
                Image(systemName: "arrow.up.forward.square").font(.system(size: 12)).foregroundStyle(Theme.text)
                    .frame(width: 22, height: 22).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(standup.isWorkspaceAgent ? "Open the Workspace agent" : "Open \(standup.name)")
        }
        .padding(.leading, 12).padding(.trailing, 8).padding(.vertical, 8)
    }

    private var detail: some View {
        HStack(alignment: .top, spacing: 24) {
            section("Done since last standup", lines: standup.done, empty: "Nothing finished yet")
            section("Doing now", lines: [standup.doing], empty: "")
            if let b = standup.blocked {
                section("Blocked / needs you", lines: [b], empty: "", tint: Theme.warning)
            }
            VStack(alignment: .trailing, spacing: 6) {
                Text(workspace?.displayName ?? standup.workspaceId).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                if let b = standup.branch {
                    Text(b).font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.middle)
                }
                if standup.source == "facts" {
                    Text("From facts").font(Theme.font(10.5)).foregroundStyle(Theme.textFaint)
                        .help("The summary model didn't answer; this standup is built from the agent's facts")
                }
            }
            .frame(maxWidth: 180, alignment: .trailing)
        }
        // In line with the Session chip: chevron (10) + gap (10) + logo (18) + gap (10).
        .padding(.leading, 12 + 48).padding(.trailing, 16).padding(.top, 2).padding(.bottom, 14)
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
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "● Working": a standup's status ("Needs you" when it waits on you).
struct StandupStatusLabel: View {
    var standup: Standup

    var body: some View {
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
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(text).font(Theme.font(11.5, .medium)).foregroundStyle(color).lineLimit(1)
        }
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
