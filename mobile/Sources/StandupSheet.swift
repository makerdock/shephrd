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
                    Text("Updated \(Date(timeIntervalSince1970: standup.generatedAt / 1000), format: .relative(presentation: .named))")
                        .font(.caption).foregroundStyle(Theme.text3)
                        .frame(maxWidth: .infinity, alignment: .center)
                } else if loading {
                    ProgressView("Asking the agents…").frame(maxWidth: .infinity).padding(.top, 40)
                } else {
                    ContentUnavailableView("Nothing to report", systemImage: "text.badge.checkmark",
                                           description: Text("No live agents or recent work in \(workspace?.displayName ?? "this project")."))
                }
            }
            .padding(Theme.Space.margin)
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
/// `-standupFixture`: a project page's header with its Standup sheet open, on `StandupFixtures` (no server), for
/// screenshots. `-standupFixture quiet` picks the short facts-only standup; `empty` the nothing-to-report sheet.
struct StandupFixtureScreen: View {
    @State private var open = true

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let pick = args.firstIndex(of: "-standupFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "full"
        let all = StandupFixtures.standups()
        let standup = pick == "empty" ? nil : all.first { $0.workspaceId == (pick == "quiet" ? "wC" : "wA") }
        let workspace = Workspace(id: standup?.workspaceId ?? "wE", name: pick == "quiet" ? "levanto-sage" : pick == "empty" ? "docs-site" : "capacitr-app",
                                  root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)
        NavigationStack {
            Theme.bg.ignoresSafeArea()
                .navigationTitle(workspace.displayName)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) { StandupButton { open = true } }
                }
        }
        .sheet(isPresented: $open) {
            NavigationStack {
                StandupSheetContent(standup: standup, workspace: workspace, loading: false, onRefresh: {}, onOpen: { _ in open = false })
            }
            .presentationBackground(Theme.sheet)
            .presentationDetents([.medium, .large])
        }
    }
}
#endif
