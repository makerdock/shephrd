import SwiftUI

/// What one agent has: its MCP servers with their status, its skills (hidden ones apart), and plugin errors.
///
/// Laid out by `AgentToolsDigest` (quiet by default, after T3 Code): the problems fold into one line ("4 need sign-in ·
/// 4 failed"), working servers are the list, claude.ai connectors never connected and servers this Workspace turned off
/// each fold into a line, and skills come grouped by source, every group folded. One search covers all of it.
///
/// Every server, skill and skill group has a switch over the Workspace's policy (`GET`/`PUT /workspaces/:id/capabilities`,
/// the same policy as Settings → Agent tools). A switch shows the policy, which the agent picks up on its next start, so
/// a line says so whenever the policy and what the agent loaded differ (`AgentToolsSwitch.pendingRestart`).
struct AgentToolsPopover: View {
    @Environment(AppStore.self) private var store
    var caps: AgentCapabilities
    @State private var policy: WorkspaceCapabilityPolicy?
    @State private var query = ""
    @State private var open: Set<String>
    @State private var saving = false
    @State private var error: String?
    /// Off-screen renders (`--render-agent-tools`) pass the policy in and draw without a ScrollView, which renders blank
    /// off screen; `.task` doesn't run there either.
    private let snapshot: Bool

    /// Disclosure ids besides the skill groups'.
    static let problemsId = "~problems", notConnectedId = "~not-connected", offId = "~off"

    init(caps: AgentCapabilities, policy: WorkspaceCapabilityPolicy? = nil, open: Set<String> = [], query: String = "") {
        self.caps = caps
        _policy = State(initialValue: policy)
        _open = State(initialValue: open)
        _query = State(initialValue: query)
        snapshot = policy != nil
    }

    var body: some View {
        let digest = AgentToolsDigest(caps, query: query)
        VStack(alignment: .leading, spacing: 10) {
            header
            searchField
            if snapshot {
                list(digest)
            } else {
                ScrollView { list(digest) }.frame(maxHeight: 440).scrollBounceBehavior(.basedOnSize)
            }
            footer
        }
        .font(Theme.font(12.5))
        .motion(Motion.quick, value: saving)
        .motion(value: error)
        .motion(value: policy == nil)
        .padding(18)
        .frame(width: 360, alignment: .leading)
        .task {
            guard !snapshot, policy == nil else { return }
            // Without the policy the switches stay disabled; the list still reads.
            if let w = try? await store.api.workspaceCapabilities(workspaceId: caps.workspaceId) { policy = w.policy }
        }
    }

    // MARK: Parts

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Agent tools").font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.textStrong)
                Text(subtitle).font(Theme.font(11.5)).foregroundStyle(Theme.text)
            }
            Spacer()
            SettingsLink { Image(systemName: "gearshape") }
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.icon)
                .help("Settings → Agent tools: every harness, sensitive servers, skills for Codex and Devin")
                .accessibilityLabel("Open Settings")
        }
    }

    private var searchField: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").foregroundStyle(Theme.text).font(.system(size: 11))
            TextField("Search \(caps.mcps.count) servers and \(caps.skills.count) skills", text: $query)
                .textFieldStyle(.plain)
            if !query.isEmpty {
                Button("Clear search", systemImage: "xmark.circle.fill") { query = "" }
                    .labelStyle(.iconOnly).buttonStyle(.borderless).foregroundStyle(Theme.text)
                    .transition(.opacity)
            }
        }
        // Aqua redesign: the mocks' `.inp`, a hairline field with radius 10 (it was a grey fill).
        .padding(.horizontal, 10).frame(height: 32)
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
        .motion(Motion.quick, value: query.isEmpty)
    }

    @ViewBuilder private func list(_ d: AgentToolsDigest) -> some View {
        // Lazy on screen (a group can hold 150 skills); plain off screen, where a lazy stack leaves rows undrawn.
        if snapshot {
            VStack(alignment: .leading, spacing: 2) { rows(d) }
        } else {
            LazyVStack(alignment: .leading, spacing: 2) { rows(d) }
        }
    }

    @ViewBuilder private func rows(_ d: AgentToolsDigest) -> some View {
        Group {
            if d.isEmpty {
                Text(query.isEmpty ? "No MCP servers or skills." : "Nothing matches \u{201C}\(query)\u{201D}.")
                    .foregroundStyle(Theme.text).padding(.vertical, 6)
            }
            if let line = d.problemLine {
                fold(Self.problemsId, title: line, icon: "exclamationmark.triangle.fill", tint: Theme.warning) {
                    ForEach(d.problems) { m in mcpRow(m) }
                    ForEach(d.pluginErrors, id: \.self) { e in
                        Text(e).font(Theme.font(11.5)).foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true).padding(.leading, 22).padding(.vertical, 2)
                    }
                    if d.problems.contains(where: { $0.status == .needsAuth }) {
                        hint("Sign in from a Claude Code terminal with /mcp; the agent picks it up on its next start.")
                    }
                }
            }

            if d.hasServerSection {
                sectionTitle("MCP servers", count: "\(d.active.count)")
                ForEach(d.active) { m in mcpRow(m) }
                if !d.notConnected.isEmpty {
                    fold(Self.notConnectedId, title: "claude.ai connectors not connected · \(d.notConnected.count)", icon: "link") {
                        ForEach(d.notConnected) { m in mcpRow(m) }
                        hint("Connect them at claude.ai → Settings → Connectors.")
                    }
                }
                if !d.off.isEmpty {
                    fold(Self.offId, title: "Off · \(d.off.count)", icon: "nosign") {
                        ForEach(d.off) { m in mcpRow(m) }
                    }
                }
            }

            if !d.skillGroups.isEmpty {
                sectionTitle("Skills", count: Self.count(shown(d.skillGroups.flatMap(\.skills)), of: d.skillCount))
                ForEach(d.skillGroups) { g in
                    fold(g.id, title: g.title, icon: g.id == AgentToolsDigest.SkillGroup.personal ? "person" : "shippingbox",
                         count: Self.count(shown(g.skills), of: g.skills.count),
                         groupSwitch: GroupSwitch(label: "Show the \(g.title) skills", on: policy.map { AgentToolsSwitch.isOn(g, $0) }) { on in
                             change { AgentToolsSwitch.setting(g.skills, on: on, in: $0) }
                         }) {
                        ForEach(g.skills) { s in skillRow(s) }
                    }
                }
            }
        }
    }

    @ViewBuilder private var footer: some View {
        if let error {
            Text(error).font(Theme.font(11.5)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
        } else if let policy, AgentToolsSwitch.pendingRestart(caps, policy) {
            Label("Changes reach this agent on its next start.", systemImage: "arrow.clockwise")
                .font(Theme.font(11.5)).foregroundStyle(Theme.text)
        } else {
            Text("Switches apply to every agent in this Workspace.").font(Theme.font(11.5)).foregroundStyle(Theme.text)
        }
    }

    // MARK: Rows

    private func mcpRow(_ m: AgentMcp) -> some View {
        // No dot on a connected server: that is the normal case, and twelve green dots say nothing.
        row(name: m.name, dot: m.status == .connected ? nil : Self.color(m), detail: Self.statusText(m),
            on: policy.map { AgentToolsSwitch.isOn(m, $0) },
            label: "Use \(m.name)") { on in change { AgentToolsSwitch.setting(m, on: on, in: $0) } }
    }

    private func skillRow(_ s: AgentSkill) -> some View {
        row(name: AgentToolsDigest.shortName(s), dot: nil, detail: nil,
            on: policy.map { AgentToolsSwitch.isOn(s, $0) },
            label: "Show \(s.name)") { on in change { AgentToolsSwitch.setting([s], on: on, in: $0) } }
            .help(s.name)
    }

    private func row(name: String, dot: Color?, detail: String?, on: Bool?, label: String,
                     _ toggle: @escaping (Bool) -> Void) -> some View {
        HStack(spacing: 8) {
            if let dot { Circle().fill(dot).frame(width: 6, height: 6).frame(width: 14) } else { Color.clear.frame(width: 14, height: 1) }
            Text(name).foregroundStyle(on == false ? Theme.textFaint : Theme.textStrong).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 8)
            // `Theme.text`, not faint: the status words carry meaning and need 4.5:1 on the popover.
            if let detail { Text(detail).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1) }
            PolicySwitch(label: label, isOn: on, disabled: saving, toggle: toggle)
        }
        .frame(minHeight: 24)
    }

    /// A folded line: chevron, icon, title, an optional count and switch; its content shows when open (or while a
    /// search matches something in it).
    private func fold<C: View>(_ id: String, title: String, icon: String, tint: Color = Theme.text, count: String? = nil,
                               groupSwitch: GroupSwitch? = nil, @ViewBuilder _ content: () -> C) -> some View {
        let expanded = open.contains(id) || !query.isEmpty
        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Button {
                    chatAnimate { if open.contains(id) { open.remove(id) } else { open.insert(id) } }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                            .rotationEffect(.degrees(expanded ? 90 : 0)).frame(width: 14)
                            .motion(Motion.quick, value: expanded)
                        Image(systemName: icon).font(.system(size: 11)).foregroundStyle(tint)
                        Text(title).foregroundStyle(tint == Theme.text ? Theme.textStrong : tint).lineLimit(1)
                        if let count { Text(count).font(Theme.mono(11.5)).foregroundStyle(Theme.text).contentTransition(.numericText()) }
                        Spacer(minLength: 8)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(title)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                if let groupSwitch { PolicySwitch(label: groupSwitch.label, isOn: groupSwitch.on, disabled: saving, toggle: groupSwitch.toggle) }
            }
            .frame(minHeight: 26)
            if expanded { content() }
        }
    }

    /// Skills shown: by the policy once it's loaded (so the counts follow the switches), else as the agent reported.
    private func shown(_ skills: [AgentSkill]) -> Int {
        guard let policy else { return skills.filter(\.enabled).count }
        return skills.filter { AgentToolsSwitch.isOn($0, policy) }.count
    }

    /// "32", or "31 of 32" when some are off.
    static func count(_ on: Int, of total: Int) -> String { on == total ? "\(total)" : "\(on) of \(total)" }

    private func sectionTitle(_ title: String, count: String) -> some View {
        HStack(spacing: 6) {
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            Text(count).font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                .contentTransition(.numericText())
            Spacer(minLength: 0)
        }
        .padding(.top, 12).padding(.bottom, 5)
        // The mocks' section head: a hairline under the title.
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .padding(.bottom, 3)
    }

    private func hint(_ text: String) -> some View {
        Text(text).font(Theme.font(11.5)).foregroundStyle(Theme.text)
            .fixedSize(horizontal: false, vertical: true).padding(.leading, 22).padding(.vertical, 3)
    }

    /// A skill group's switch on its folded line.
    private struct GroupSwitch {
        var label: String
        var on: Bool?
        var toggle: (Bool) -> Void
    }

    private var subtitle: String {
        let harness = caps.harness == .unknown ? "agent" : TabAgentKind.displayName(caps.harness.rawValue)
        let source = caps.source == .live ? "reported by the agent" : "from its config at launch"
        return "\(harness) · \(source) · \(Fmt.ago(caps.observedAt))"
    }

    // MARK: Saving

    /// Applies `edit` to the policy at once and PUTs the whole policy; a failure puts the old one back and says why.
    private func change(_ edit: (WorkspaceCapabilityPolicy) -> WorkspaceCapabilityPolicy) {
        guard let before = policy, !snapshot else { return }
        let after = edit(before)
        guard after != before else { return }
        policy = after
        saving = true
        Task {
            defer { saving = false }
            do {
                policy = try await store.api.setWorkspaceCapabilityPolicy(workspaceId: caps.workspaceId, policy: after).policy
                error = nil
            } catch {
                policy = before
                self.error = "Couldn't save: \(error.localizedDescription)"
            }
        }
    }

    // MARK: Status words

    static func statusText(_ m: AgentMcp) -> String {
        switch m.status {
        case .connected: return ""
        case .failed: return "failed"
        case .needsAuth: return m.isClaudeAiConnector ? "" : "needs sign-in"
        case .pending: return "starting"
        case .configured: return "configured"
        case .denied: return m.sensitive == true ? "sensitive" : ""
        case .unknown: return ""
        }
    }

    static func color(_ m: AgentMcp) -> Color {
        switch m.status {
        case .connected, .configured: return Theme.ok
        case .failed, .needsAuth: return m.isProblem ? Theme.warning : Theme.iconFaint
        default: return Theme.iconFaint
        }
    }
}
