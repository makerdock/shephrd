import SwiftUI

/// The Workspace header's buttons, right of the name: Playbook, Standup, Requests, the right column toggle.
/// `compact` draws them as icons (`ActionLabelStyle`; the titles stay the tooltip and VoiceOver label), for a window
/// too narrow for the name and the full labels side by side. The popovers' state lives in `WorkspaceHeader`, so
/// folding to icons doesn't close an open popover's binding.
struct WorkspaceHeaderActions: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var detail: DetailColumn?
    var total: CGFloat
    var compact: Bool
    @Binding var showStandup: Bool
    @Binding var showRequests: Bool

    var body: some View {
        // `IdleSettlesTests`: a layout pass must not rebuild these (the header's `ViewThatFits` did, on every pass).
        let _ = RenderProbe.hit(compact ? "workspaceHeaderActions.compact" : "workspaceHeaderActions.full")
        HStack(spacing: 8) {
            Button("Playbook", systemImage: "book.closed") { store.showPlaybook = true }
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(style)
                .help("How this Workspace agent works (⇧⌘P)")
            Button("Standup", systemImage: "text.badge.checkmark", action: toggleStandup)
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(style)
                .help("This Workspace's standup: done, doing, needs you, next")
                .popover(isPresented: $showStandup, arrowEdge: .bottom) { WorkspaceStandupPopover(workspace: workspace) }
            Button("Requests", systemImage: "list.bullet.rectangle") { showRequests.toggle() }
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(style)
                .help("Requests")
                .popover(isPresented: $showRequests, arrowEdge: .bottom) { RequestsPopover(workspace: workspace) }
            if let detail { DetailToggleButton(column: detail, total: total) }
        }
        .fixedSize()
    }

    private var style: QuietButtonStyle {
        QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12.5, horizontal: compact ? 9 : 10, vertical: 5)
    }

    private func toggleStandup() { store.standupFor = store.standupFor == workspace.id ? nil : workspace.id }
}
