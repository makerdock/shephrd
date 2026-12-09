import SwiftUI

/// The Workspace tab's "Standup" quick action: that Workspace's project standup in a popover under the header button
/// (also opened by the sidebar row's context menu, `AppStore.openStandup`). The card is
/// the Overview's own `ProjectStandupCard`; around it, when it was written and a Refresh (`GET /standups?workspaceId=`).
/// Aqua redesign: a 20 pt bold title over a hairline, Refresh as an outlined capsule, the card swapping in through `Motion`.
struct WorkspaceStandupPopover: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspace: Workspace

    var body: some View {
        let standup = store.standups[workspace.id]
        let loading = store.loadingStandupFor.contains(workspace.id)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("Standup").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                if let standup {
                    Text("Updated \(Fmt.duration(since: standup.generatedAt)) ago").font(Theme.font(12)).foregroundStyle(Theme.text)
                        .contentTransition(.numericText())
                }
                if loading { Spinner(size: 11).motionTransition(Motion.item) }
                Spacer()
                Button { Task { await store.loadStandup(workspaceId: workspace.id) } } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .buttonStyle(FolioButtonStyle())
                .disabled(loading)
                .help("Ask the agents for a fresh standup")
            }
            .padding(.horizontal, 18).padding(.vertical, 14)
            .motion(Motion.standard, value: loading)
            Rectangle().fill(Theme.line).frame(height: 1)
            let content = Group {
                if let standup {
                    ProjectStandupCard(standup: standup, workspace: workspace)
                        .motionTransition(Motion.item)
                } else if loading {
                    // Loading with nothing yet: the card's skeleton, with the words for VoiceOver.
                    FolioSkeleton(lines: 5).padding(20).folioCard()
                        .accessibilityElement().accessibilityLabel("Asking the agents…")
                        .motionTransition(Motion.item)
                } else {
                    Text(loading ? "Asking the agents…" : "Nothing to report: no live agents or recent work in \(workspace.displayName).")
                        .font(Theme.font(14)).foregroundStyle(Theme.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .motionTransition(Motion.item)
                }
            }
            .padding(18)
            .motion(Motion.standard, value: standup?.id)
            .motion(Motion.standard, value: loading)
            // ImageRenderer can't draw an NSScrollView: the snapshot draws the card whole.
            if snapshot { content } else { ScrollView { content }.frame(maxHeight: 520) }
        }
        .frame(width: 460)
        .background(Theme.sheet)
        .task(id: workspace.id) { await store.loadStandup(workspaceId: workspace.id) }
    }
}
