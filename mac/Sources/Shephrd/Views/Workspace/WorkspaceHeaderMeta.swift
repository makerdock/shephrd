import SwiftUI

/// The Workspace header's second line: the "Workspace agent" badge, the agent's Agent tools chip (`AgentToolsChip`, one
/// line: it shortens to "22 MCPs · 306 skills" and a warning icon rather than wrap), then "N sessions · M working",
/// "K need you" (scrolls to Needs you) and the agent's status. A `FlowRow`, like `ProjectHeaderMeta`: in a narrow
/// window it wraps between facts, never inside one.
struct WorkspaceHeaderMeta: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var inVoice: Bool

    var body: some View {
        let sessions = store.projects(in: workspace)
        let working = sessions.filter { $0.status == .working || $0.spawned.contains { $0.status == .working } }.count
        let needs = store.attentionCount(workspace.id)
        FlowRow(spacing: 12, lineSpacing: 6) {
            Pill(text: "Workspace agent", fill: Theme.ink3, color: Theme.textStrong, size: 11.5).fixedSize().frame(minHeight: 24)
            if let harness = store.agentState(workspace.id).harness {
                HarnessChip(harness: harness, size: 14, font: Theme.font(13.5)).frame(minHeight: 24)
            }
            // The Workspace agent's MCP servers and skills (`AgentToolsChip.swift`).
            AgentToolsChip(paneId: AgentToolsChip.workspaceAgentPane(workspace.id)).frame(minHeight: 24)
            if inVoice { Text("In a voice call").frame(minHeight: 24) }
            Text("\(Fmt.plural(sessions.count, "session")) · \(working) working").frame(minHeight: 24)
            Button { store.focusNeedsYou += 1 } label: {
                Text("\(needs) need\(needs == 1 ? "s" : "") you").foregroundStyle(needs > 0 ? Theme.warning : Theme.text)
            }
            .buttonStyle(.plain)
            .help("Show Needs you")
            .frame(minHeight: 24)
            AgentStatusLabel(state: store.agentState(workspace.id)).frame(minHeight: 24)
        }
        .font(Theme.font(13.5)).foregroundStyle(Theme.text)
        .lineLimit(1)
    }
}
