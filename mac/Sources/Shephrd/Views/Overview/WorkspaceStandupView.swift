import SwiftUI

/// The Workspace tab's "Standup" quick action: that Workspace's project standup in a popover under the header button
/// (also opened by ⌘K "Standup: <workspace>" and the sidebar row's context menu, `AppStore.openStandup`). The card is
/// the Overview's own `ProjectStandupCard`; around it, when it was written and a Refresh (`GET /standups?workspaceId=`).
struct WorkspaceStandupPopover: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspace: Workspace

    var body: some View {
        let standup = store.standups[workspace.id]
        let loading = store.loadingStandupFor.contains(workspace.id)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("Standup").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                if let standup {
                    Text("Updated \(Fmt.duration(since: standup.generatedAt)) ago").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
                if loading { Spinner(size: 11) }
                Spacer()
                Button { Task { await store.loadStandup(workspaceId: workspace.id) } } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12, horizontal: 9, vertical: 4))
                .disabled(loading)
                .help("Ask the agents for a fresh standup")
            }
            .padding(14)
            Rectangle().fill(Theme.line).frame(height: 1)
            let content = Group {
                if let standup {
                    ProjectStandupCard(standup: standup, workspace: workspace)
                } else {
                    Text(loading ? "Asking the agents…" : "Nothing to report: no live agents or recent work in \(workspace.displayName).")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(14)
            // ImageRenderer can't draw an NSScrollView: the snapshot draws the card whole.
            if snapshot { content } else { ScrollView { content }.frame(maxHeight: 520) }
        }
        .frame(width: 460)
        .background(Theme.surface)
        .task(id: workspace.id) { await store.loadStandup(workspaceId: workspace.id) }
    }
}
