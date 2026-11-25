import SwiftUI

/// "capacitr-app  Workspace agent   [Playbook] [Standup] [Requests]" and "N sessions · M working · K need you · <agent status>".
///
/// Two lines, the same pattern as the Session/Project header (`ProjectHeader`, #155):
/// 1. The logo and the Workspace's name in full (`ProjectHeaderTitleLine`), the actions on the right
///    (`WorkspaceHeaderActions`). The actions fold to icons before the name is squeezed.
/// 2. One metadata line (`WorkspaceHeaderMeta`): the "Workspace agent" badge, the Agent tools chip (one line, never
///    wrapped), then the counts and the agent's status.
///
/// Regression: everything sat on one row with nothing fixed, so the badge truncated ("Workspace a…"), the chip wrapped
/// onto three lines and, in a narrow window, every button label wrapped letter by letter.
struct WorkspaceHeader: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var inVoice: Bool
    /// The right column's show/hide toggle (nil: no toggle, e.g. off-screen renders).
    var detail: DetailColumn? = nil
    var total: CGFloat = 0
    @State private var showRequests = false
    /// The Standup popover is open: follows `AppStore.standupFor`, so the sidebar can open it too.
    @State private var showStandup = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Full labels while the name keeps its one-line width beside them, else icons.
            ViewThatFits(in: .horizontal) {
                titleLine(titleMinWidth: nil, compact: false)
                titleLine(titleMinWidth: 0, compact: true)
            }
            WorkspaceHeaderMeta(workspace: workspace, inVoice: inVoice)
        }
        .padding(.horizontal, 40)
        .padding(.top, 28)
        .padding(.bottom, 12)
        .onChange(of: store.standupFor, initial: true) { showStandup = store.standupFor == workspace.id }
        .onChange(of: showStandup) {
            // Closed by a click outside or Esc: clear it, and give the composer its focus back.
            guard !showStandup, store.standupFor == workspace.id else { return }
            store.standupFor = nil
            store.requestComposerFocus(force: true)
        }
        .onChange(of: showRequests) { if !showRequests { store.requestComposerFocus(force: true) } }
    }

    private func titleLine(titleMinWidth: CGFloat?, compact: Bool) -> some View {
        ProjectHeaderTitleLine(title: workspace.displayName, help: workspace.root ?? workspace.name, titleMinWidth: titleMinWidth) {
            WorkspaceLogoView(workspace: workspace, size: 28).padding(.top, 2)
        } actions: {
            WorkspaceHeaderActions(workspace: workspace, detail: detail, total: total, compact: compact,
                                   showStandup: $showStandup, showRequests: $showRequests)
        }
    }
}
