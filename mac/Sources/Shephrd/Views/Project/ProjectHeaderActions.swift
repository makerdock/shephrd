import SwiftUI

/// The header's buttons, right of the title: MCPs/skills chip, Subagents, Open in herdr, the detail column toggle.
/// `compact` draws them as icons (labels kept for VoiceOver and tooltips), for a window too narrow for the title
/// and the full labels side by side.
struct ProjectHeaderActions: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator
    var detail: DetailColumn?
    var total: CGFloat
    var compact: Bool

    var body: some View {
        HStack(spacing: 8) {
            // The lead agent's MCP servers and skills (`AgentToolsChip.swift`).
            AgentToolsChip(paneId: orchestrator.leadPaneId, compact: compact)
            Button("Subagents", systemImage: "slider.horizontal.3", action: openSubagents)
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, horizontal: compact ? 9 : 12))
                .help("Subagents")
            Button("Open in herdr", systemImage: "arrow.up.forward.square", action: openInHerdr)
                .labelStyle(ActionLabelStyle(compact: compact))
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.textStrong, horizontal: compact ? 9 : 12))
                .help("Open in herdr")
            if let detail { DetailToggleButton(column: detail, total: total) }
        }
        .fixedSize()
    }

    private func openSubagents() { store.subagentsFor = orchestrator.id }
    private func openInHerdr() { store.focus(paneId: orchestrator.leadPaneId) }
}

/// Icon and title, or the icon alone when compact (the title stays the accessibility label).
private struct ActionLabelStyle: LabelStyle {
    var compact: Bool

    func makeBody(configuration: Configuration) -> some View {
        if compact {
            configuration.icon.font(.system(size: 13))
        } else {
            TitleAndIconLabelStyle().makeBody(configuration: configuration)
        }
    }
}
