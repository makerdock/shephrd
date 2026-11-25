import SwiftUI

/// The counts on an agent's Agent tools chip ("11 MCPs · 140 skills · ⚠ 3"), from its `AgentCapabilities`.
/// Pure so it can be tested: what counts as usable and what counts as a warning lives here only.
struct AgentToolsSummary: Equatable {
    /// MCP servers the agent can use: everything but the denied ones (connected, configured, pending, needs-auth, failed).
    var mcps: Int
    /// Skills the policy doesn't hide.
    var skills: Int
    /// Failed or needs-auth MCP servers, plus plugin load errors.
    var warnings: Int

    init(_ caps: AgentCapabilities) {
        mcps = caps.mcps.filter { $0.status != .denied }.count
        skills = caps.skills.filter(\.enabled).count
        warnings = caps.mcps.filter { $0.status == .failed || $0.status == .needsAuth }.count + caps.pluginErrors.count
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
    @State private var open = false

    var body: some View {
        Group {
            if let caps = store.agentCapabilities[paneId] {
                let summary = AgentToolsSummary(caps)
                Button { open.toggle() } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "puzzlepiece.extension").font(.system(size: compact ? 13 : 11))
                        if !compact { AgentToolsChipText(summary: summary) }
                    }
                    .foregroundStyle(summary.warnings > 0 ? Theme.warning : Theme.text)
                }
                .buttonStyle(compact ? QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, horizontal: 9)
                             : QuietButtonStyle(fill: Theme.ink2, foreground: Theme.text, size: 12, horizontal: 10, vertical: 5))
                .help(compact ? "This agent's MCP servers and skills: \(summary.text)" : "This agent's MCP servers and skills")
                .accessibilityLabel("MCP servers and skills: \(summary.text)")
                .popover(isPresented: $open, arrowEdge: .bottom) { AgentToolsPopover(caps: caps) }
                .onChange(of: open) { if !open { store.requestComposerFocus(force: true) } }
            }
        }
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
    }
}

/// What one agent has: its MCP servers with their status, its skills (hidden ones apart), and plugin errors.
struct AgentToolsPopover: View {
    var caps: AgentCapabilities
    @State private var showSkills = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Agent tools").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text(subtitle).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
            }

            if !caps.pluginErrors.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(caps.pluginErrors, id: \.self) { e in
                        Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(Theme.warning)
                    }
                }
                .font(Theme.font(12))
            }

            group("MCP servers", count: caps.mcps.filter { $0.status != .denied }.count) {
                if caps.mcps.isEmpty { Text("None").foregroundStyle(Theme.textFaint) }
                ForEach(sortedMcps) { m in
                    HStack(spacing: 8) {
                        Image(systemName: Self.icon(m.status)).foregroundStyle(Self.color(m.status)).frame(width: 14)
                        Text(m.name).foregroundStyle(m.status == .denied ? Theme.textFaint : Theme.textStrong).lineLimit(1)
                        Spacer(minLength: 12)
                        Text(Self.statusText(m)).foregroundStyle(Theme.textFaint)
                    }
                }
            }

            let enabled = caps.skills.filter(\.enabled)
            let hidden = caps.skills.filter { !$0.enabled }
            group("Skills", count: enabled.count) {
                if caps.skills.isEmpty { Text("None").foregroundStyle(Theme.textFaint) }
                if !enabled.isEmpty {
                    Button(showSkills ? "Hide the list" : "Show all \(enabled.count)") { showSkills.toggle() }
                        .buttonStyle(.link).font(Theme.font(12))
                    if showSkills {
                        Text(enabled.map(\.name).sorted().joined(separator: ", "))
                            .foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    }
                }
                if !hidden.isEmpty {
                    Text("Hidden by this Workspace: \(hidden.map(\.name).sorted().joined(separator: ", "))")
                        .foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
                }
            }

            Text("Change what this Workspace's agents get in Settings → Agent tools.")
                .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
        }
        .font(Theme.font(12.5))
        .padding(16)
        .frame(width: 340, alignment: .leading)
    }

    private var subtitle: String {
        let harness = caps.harness == .unknown ? "agent" : TabAgentKind.displayName(caps.harness.rawValue)
        let source = caps.source == .live ? "reported by the agent" : "from its config at launch"
        return "\(harness) · \(source) · \(Fmt.ago(caps.observedAt))"
    }

    /// Problems first, then usable ones, then denied; by name within each.
    private var sortedMcps: [AgentMcp] {
        func rank(_ s: AgentMcpStatus) -> Int {
            switch s {
            case .failed, .needsAuth: return 0
            case .denied: return 2
            default: return 1
            }
        }
        return caps.mcps.sorted { (rank($0.status), $0.name) < (rank($1.status), $1.name) }
    }

    private func group<C: View>(_ title: String, count: Int, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(title) · \(count)").font(Theme.font(12, .semibold)).foregroundStyle(Theme.text)
            content()
        }
    }

    static func statusText(_ m: AgentMcp) -> String {
        switch m.status {
        case .connected: return "connected"
        case .failed: return "failed"
        case .needsAuth: return "needs sign-in"
        case .pending: return "starting"
        case .configured: return "configured"
        case .denied: return m.sensitive == true ? "off: sensitive" : "denied"
        case .unknown: return ""
        }
    }

    static func icon(_ s: AgentMcpStatus) -> String {
        switch s {
        case .connected, .configured: return "checkmark.circle.fill"
        case .failed, .needsAuth: return "exclamationmark.triangle.fill"
        case .pending: return "clock"
        case .denied: return "nosign"
        case .unknown: return "questionmark.circle"
        }
    }

    static func color(_ s: AgentMcpStatus) -> Color {
        switch s {
        case .connected, .configured: return Theme.ok
        case .failed, .needsAuth: return Theme.warning
        default: return Theme.textFaint
        }
    }
}
