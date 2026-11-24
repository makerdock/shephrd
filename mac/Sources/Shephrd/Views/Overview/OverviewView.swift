import AppKit
import SwiftUI

/// The Overview page (the sidebar's "Overview"), one vertical page: "Needs you" across every Workspace on top, then
/// one standup per project. Needs you is the right panel's own card (`NeedsYouView`: one paged card per Workspace, the
/// same buttons), grouped under each Workspace's logo and name in an adaptive grid. Standups are one
/// `ProjectStandupCard` per Workspace (folder) in the same kind of grid: the project's rolled-up Done / Doing / Needs
/// you / Next, written about the project as a whole; projects waiting on you first, then the most recent. Its header
/// opens the Workspace agent tab. No horizontal carousel (it replaced the PR #15 card strip, docs/screens/overview/).
struct OverviewView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot

    /// A Needs-you card is never narrower than this, so it lays out as it does in the right panel.
    static let cardMinWidth: CGFloat = 320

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
        // The card's summary starts a reply in that Workspace agent's chat: go there, so the composer is in view.
        // (`startReply(to:)` opens the tab itself now: the Workspace agent's, or the Session's the card came from.)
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
                .buttonStyle(.plain).help("Refresh the standups").accessibilityLabel("Refresh the standups")
            }
            if list.isEmpty {
                Text(store.loadingStandups ? "Asking the agents…" : "No active projects right now.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).padding(.vertical, 6)
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: Self.cardMinWidth), spacing: 18, alignment: .top)],
                          alignment: .leading, spacing: 18) {
                    ForEach(list) { s in
                        ProjectStandupCard(standup: s, workspace: store.workspaces.first { $0.id == s.workspaceId })
                    }
                }
            }
        }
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
