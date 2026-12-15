import SwiftUI

/// The counts on an agent's Agent tools chip ("11 MCPs · 140 skills · ⚠ 3"), from its `AgentCapabilities`.
/// Pure so it can be tested: what counts as usable and what counts as a warning lives here only.
struct AgentToolsSummary: Equatable {
    /// MCP servers the agent can use: everything but the denied ones (connected, configured, pending, needs-auth, failed).
    var mcps: Int
    /// Skills the policy doesn't hide.
    var skills: Int
    /// Failed or needs-auth MCP servers (`AgentMcp.isProblem`: not a claude.ai connector never connected), plus plugin
    /// load errors.
    var warnings: Int

    init(_ caps: AgentCapabilities) {
        mcps = caps.mcps.filter { $0.status != .denied }.count
        skills = caps.skills.filter(\.enabled).count
        warnings = caps.mcps.filter(\.isProblem).count + caps.pluginErrors.count
    }

    var text: String {
        var parts = [shortText]
        if warnings > 0 { parts.append("⚠ \(warnings)") }
        return parts.joined(separator: " · ")
    }

    /// "22 MCPs · 306 skills": the chip when the full text doesn't fit on one line (the warnings become an icon).
    var shortText: String {
        ["\(mcps) MCP\(mcps == 1 ? "" : "s")", Fmt.plural(skills, "skill")].joined(separator: " · ")
    }
}

/// The chat-header chip on an agent (a Project's lead pane, or `workspace-agent:<workspaceId>`): its MCP servers and
/// skills in one line, opening `AgentToolsPopover`. Loaded once with `GET /agents/:paneId/capabilities`, then kept
/// live from SSE `capabilities` (`AppStore.agentCapabilities`). Hidden until there is something to show (an older
/// server, or a pane the route doesn't know, answers 404).
struct AgentToolsChip: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    /// Only the icon (the header's narrow layout); the counts stay in the tooltip and the accessibility label.
    var compact = false
    /// Replaces the popover: the Workspace header opens its Skills viewer instead.
    var onOpen: (() -> Void)? = nil
    @State private var open = false

    var body: some View {
        Group {
            if let caps = store.agentCapabilities[paneId] {
                let summary = AgentToolsSummary(caps)
                Button { if let onOpen { onOpen() } else { open.toggle() } } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "puzzlepiece.extension").font(.system(size: compact ? 13 : 11))
                        if !compact { AgentToolsChipText(summary: summary) }
                    }
                    .foregroundStyle(summary.warnings > 0 ? Theme.warning : Theme.text)
                }
                // Aqua redesign: a hairline capsule (it was a filled grey chip).
                .buttonStyle(compact ? ChatButtonStyle(kind: .outline, size: 13, horizontal: 9, vertical: 6)
                             : ChatButtonStyle(kind: .outline, size: 12, horizontal: 11, vertical: 5))
                .help(compact ? "This agent's MCP servers and skills: \(summary.text)" : "This agent's MCP servers and skills")
                .accessibilityLabel("MCP servers and skills: \(summary.text)")
                .popover(isPresented: $open, arrowEdge: .bottom) { AgentToolsPopover(caps: caps) }
                .onChange(of: open) { if !open { store.requestComposerFocus(force: true) } }
            }
        }
        // The chip arriving once its counts are read.
        .motion(value: store.agentCapabilities[paneId] != nil)
        .task(id: paneId) {
            guard store.agentCapabilities[paneId] == nil else { return }
            // A failed read leaves the chip hidden; the next `capabilities` event fills it in.
            if let caps = try? await store.api.agentCapabilities(paneId: paneId) { store.agentCapabilities[paneId] = caps }
        }
    }

    /// The Workspace agent's id on the capabilities routes (not its chat pane, `agent:<id>`).
    static func workspaceAgentPane(_ workspaceId: String) -> String { "workspace-agent:\(workspaceId)" }
}

/// The chip's counts on one line, never wrapped: "22 MCPs · 306 skills · ⚠ 10" when it fits, else "22 MCPs · 306 skills"
/// with the warning as an icon (the full text stays in the chip's accessibility label). Regression: in the Workspace
/// header the chip shared one row with everything else and its text wrapped onto three lines.
struct AgentToolsChipText: View {
    var summary: AgentToolsSummary

    var body: some View {
        ViewThatFits(in: .horizontal) {
            Text(summary.text).fixedSize()
            HStack(spacing: 5) {
                Text(summary.shortText).lineLimit(1)
                if summary.warnings > 0 { Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10)) }
            }
        }
        .monospacedDigit()
        .contentTransition(.numericText())
        .motion(Motion.quick, value: summary)
    }
}

// `AgentToolsPopover` (what one agent has: its MCP servers with their status, its skills, and plugin errors) is in
// AgentToolsPopover.swift, laid out by `AgentToolsDigest` (Models/AgentToolsDigest.swift).
