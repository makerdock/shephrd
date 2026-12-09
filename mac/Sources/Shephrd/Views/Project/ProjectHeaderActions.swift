import SwiftUI

/// The header's buttons, right of the title: MCPs/skills chip, Subagents, Open in herdr, the detail column toggle.
/// `compact` draws them as icons (labels kept for VoiceOver and tooltips), for a window too narrow for the title
/// and the full labels side by side.
/// Aqua redesign: Subagents and Open in herdr are outlined capsules (`PageCapsuleStyle`, the mock's `.btn`).
struct ProjectHeaderActions: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var detail: DetailColumn?
    var total: CGFloat
    var compact: Bool

    var body: some View {
        HStack(spacing: 6) {
            // The lead agent's MCP servers and skills (`AgentToolsChip.swift`).
            AgentToolsChip(paneId: orchestrator.leadPaneId, compact: compact)
            Button("Subagents", systemImage: "slider.horizontal.3", action: openSubagents)
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(PageCapsuleStyle(horizontal: compact ? 8 : 13))
                .help("Subagents")
            if !store.demo {
                let pane = store.chatPane(for: orchestrator)
                let open = store.takeovers[pane] != nil
                Button("Take over", systemImage: "terminal") { open ? store.endTakeover(paneId: pane) : store.beginTakeover(paneId: pane) }
                    .labelStyle(ActionLabelStyle(compact: compact))
                    .buttonStyle(QuietButtonStyle(fill: open ? Theme.ok.opacity(0.18) : Theme.ink2, foreground: open ? Theme.ok : Theme.textStrong, horizontal: compact ? 9 : 12))
                    .help(open ? "Back to chat" : "Take over this Session's terminal: see everything it prints and type into it as you would in tmux")
            }
            Button("Open in herdr", systemImage: "arrow.up.forward.square", action: openInHerdr)
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(PageCapsuleStyle(horizontal: compact ? 8 : 13))
                .help("Open in herdr")
            if let detail { DetailToggleButton(column: detail, total: total) }
        }
        .fixedSize()
    }

    private func openSubagents() { store.subagentsFor = orchestrator.id }
    private func openInHerdr() { store.focus(paneId: orchestrator.leadPaneId) }
}

// `ActionLabelStyle` (icon alone when compact) lives in Components/ActionLabelStyle.swift, shared with the Workspace header.
