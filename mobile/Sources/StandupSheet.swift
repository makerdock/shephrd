import SwiftUI

/// Which project's Standup sheet is open (`ProjectsHome`): a project page's header button, or a long-press on its tile
/// in the bottom bar or its row in All projects.
struct StandupScope: Identifiable {
    var workspaceId: String
    var id: String { workspaceId }
}

/// One project's standup in a sheet: the Overview's own `ProjectStandupCard`, when it was written, and Refresh
/// (`GET /api/standups?workspaceId=`). Tapping the card closes the sheet on that project's Chat.
struct StandupSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let workspaceId: String

    var body: some View {
        StandupSheetContent(
            standup: store.standups[workspaceId],
            workspace: store.workspace(workspaceId),
            loading: store.loadingStandupFor.contains(workspaceId),
            onRefresh: { Task { await store.loadStandup(workspaceId) } },
            onOpen: { s in
                store.open(s)
                dismiss()
            }
        )
        .task(id: workspaceId) { await store.loadStandup(workspaceId) }
        .refreshable { await store.loadStandup(workspaceId) }
    }
}

/// The sheet's page, without the store (the `-standupFixture` screen draws it on fixtures).
struct StandupSheetContent: View {
    @Environment(\.dismiss) private var dismiss
    let standup: Standup?
    let workspace: Workspace?
    let loading: Bool
    var onRefresh: () -> Void
    var onOpen: (Standup) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.m) {
                if let standup {
                    ProjectStandupCard(standup: standup, workspace: workspace) { onOpen(standup) }
                        .motionTransition(Motion.pageSwap)
                    Text("Updated \(Date(timeIntervalSince1970: standup.generatedAt / 1000), format: .relative(presentation: .named))")
                        .font(Theme.text(.caption)).foregroundStyle(Theme.text3)
                        .frame(maxWidth: .infinity, alignment: .center)
                } else if loading {
                    ProgressView("Asking the agents…").frame(maxWidth: .infinity).padding(.top, 40)
                        .motionTransition(Motion.pageSwap)
                } else {
                    ContentUnavailableView("Nothing to report", systemImage: "text.badge.checkmark",
                                           description: Text("No live agents or recent work in \(workspace?.displayName ?? "this project")."))
                }
            }
            .padding(Theme.Space.margin)
            // "Asking the agents…" → the standup (or "Nothing to report"), and a refresh's new one.
            .motion(value: standup?.generatedAt)
            .motion(value: loading)
        }
        .background(Theme.sheet)
        .navigationTitle("Standup")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(action: onRefresh) {
                    if loading { ProgressView() } else { Image(systemName: "arrow.clockwise") }
                }
                .disabled(loading)
                .accessibilityLabel("Refresh the standup")
            }
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
        }
    }
}

/// The project page's header button that opens its Standup sheet.
struct StandupButton: View {
    var action: () -> Void

    var body: some View {
        Button("Standup", systemImage: "text.badge.checkmark", action: action)
            .labelStyle(.iconOnly)
            .accessibilityHint("Shows this project's standup")
    }
}

#if DEBUG
/// `-standupFixture [full|quiet|empty|bar]`: a project page's header and bottom bar with its Standup sheet open, on
/// `StandupFixtures` (no server), for screenshots. `full` (default) is lumen-app, `quiet` the short facts-only
/// levanto-sage, `empty` a project with nothing to report; `bar` starts closed, so a long-press on a tile shows its menu.
struct StandupFixtureScreen: View {
    @State private var open: StandupScope?
    @State private var selected = "wA"

    private static let names = ["wA": "lumen-app", "wB": "lumen-contracts", "wC": "levanto-sage", "wE": "docs-site"]

    var body: some View {
        let tiles = ["wA", "wB", "wC"].map(Self.workspace)
        NavigationStack {
            Theme.bg.ignoresSafeArea()
                .navigationTitle(Self.names[selected] ?? "")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) { StandupButton { open = StandupScope(workspaceId: selected) } }
                }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            // The bottom bar's tiles, with the plain bar's long-press menu (`ProjectBar.tile`).
            HStack(spacing: 0) {
                ForEach(tiles) { ws in
                    Button { selected = ws.id } label: { ProjectTileLabel(workspace: ws, selected: ws.id == selected) }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button("Standup", systemImage: "text.badge.checkmark") { open = StandupScope(workspaceId: ws.id) }
                            Button("Reorder Projects", systemImage: "arrow.left.arrow.right") {}
                        }
                        .accessibilityLabel(ws.displayName)
                }
            }
            .padding(.vertical, 10)
            .background(Theme.chrome)
        }
        .sheet(item: $open) { scope in
            let standup = scope.workspaceId == "wE" ? nil : StandupFixtures.standups().first { $0.workspaceId == scope.workspaceId }
            NavigationStack {
                StandupSheetContent(standup: standup, workspace: Self.workspace(scope.workspaceId), loading: false,
                                    onRefresh: {}, onOpen: { _ in open = nil })
            }
            .presentationBackground(Theme.sheet)
            .presentationDetents([.medium, .large])
        }
        .onAppear {
            let args = ProcessInfo.processInfo.arguments
            let pick = args.firstIndex(of: "-standupFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "full"
            let id = ["full": "wA", "quiet": "wC", "empty": "wE"][pick]
            if let id {
                selected = id == "wE" ? "wA" : id
                open = StandupScope(workspaceId: id)
            }
        }
    }

    private static func workspace(_ id: String) -> Workspace {
        Workspace(id: id, name: names[id] ?? id, root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
    }
}
#endif
