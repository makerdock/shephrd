import SwiftUI

/// The Workspace header's second line: the "Workspace agent" badge, the agent's Agent tools chip (`AgentToolsChip`, one
/// line: it shortens to "22 MCPs · 306 skills" and a warning icon rather than wrap), then "N sessions · M working",
/// "K need you" (scrolls to Needs you) and the agent's status. A `FlowRow`, like `ProjectHeaderMeta`: in a narrow
/// window it wraps between facts, never inside one.
///
/// Aqua redesign: it reads as one status sentence, then the chips: "3 sessions, 1 working." in ink, "2 need you." in
/// the accent colour (still the button that shows Needs you), "Workspace agent idle" with its dot, then the harness and
/// Agent tools chips. The "Workspace agent" badge became the subject of that last part.
struct WorkspaceHeaderMeta: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    var inVoice: Bool
    /// The Agent tools chip opens the Skills viewer (nil: its own popover, as in a Project's header).
    var openSkills: (() -> Void)? = nil

    var body: some View {
        let sessions = store.projects(in: workspace)
        let working = sessions.filter { $0.status == .working || $0.spawned.contains { $0.status == .working } }.count
        let needs = store.attentionCount(workspace.id)
        FlowRow(spacing: 10, lineSpacing: 6) {
            Text("\(Fmt.plural(sessions.count, "session")), \(working == 0 ? "none" : "\(working)") working.")
                .font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                .contentTransition(.numericText())
                .frame(minHeight: 24)
            Button { store.focusNeedsYou += 1 } label: {
                Text(needs == 0 ? "Nothing needs you." : "\(needs) need\(needs == 1 ? "s" : "") you.")
                    .font(Theme.font(15, .semibold))
                    .foregroundStyle(needs > 0 ? Theme.accent : Theme.text)
                    .contentTransition(.numericText())
            }
            .buttonStyle(.plain)
            .help("Show Needs you")
            .frame(minHeight: 24)
            AgentStatusLabel(state: store.agentState(workspace.id), subject: "Workspace agent")
                .font(Theme.font(15)).frame(minHeight: 24)
            if let harness = store.agentState(workspace.id).harness {
                HarnessChip(harness: harness, size: 14, font: Theme.font(13.5)).frame(minHeight: 24)
            }
            // The Workspace agent's MCP servers and skills (`AgentToolsChip.swift`).
            AgentToolsChip(paneId: AgentToolsChip.workspaceAgentPane(workspace.id), onOpen: openSkills).frame(minHeight: 24)
            if inVoice { Text("In a voice call").frame(minHeight: 24) }
        }
        .font(Theme.font(13.5)).foregroundStyle(Theme.text)
        .lineLimit(1)
        .motion(Motion.quick, value: needs)
        .motion(Motion.quick, value: working)
    }
}
