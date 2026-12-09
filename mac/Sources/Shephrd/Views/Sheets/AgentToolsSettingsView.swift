import AppKit
import SwiftUI

/// Settings → Agent tools: the MCP servers and skills each harness (Claude, Codex, Devin) gives this Workspace's
/// orchestrators, and the Workspace's policy over them (docs/API.md "Agent tools").
///
/// - Rows come from `GET /api/workspaces/:id/capabilities`; a column per harness shows ✓ present, "off" (listed but
///   switched off in that harness's config), — missing, or ⚠ when an agent of that harness in this Workspace reported it
///   failed or needing sign-in (from `AppStore.agentCapabilities`, loaded here for the Workspace agent and each lead).
/// - Sensitive MCP servers carry a lock tag with their reasons; they're off for Sessions until "Sessions" opts them in.
/// - Every toggle sends the whole `WorkspaceCapabilityPolicy` once (`PUT`) and shows the server's answer.
/// - A drift banner says what a harness lacks of your Claude MCPs ("Codex is missing 3 of your Claude MCPs").
/// - "Link my Claude skills for Codex/Devin" always shows the plan (`GET …/skills-link`) before it links (`POST`);
///   Unlink (`DELETE`) removes only what Shephrd linked.
/// - Names only: nothing here ever carries an env value, a header or an argument.
struct AgentToolsSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var workspaceId: String?
    @State private var caps: WorkspaceCapabilities?
    @State private var link: SkillLinkStatus?
    /// The skills-link plan on screen, waiting for "Link N skills" or Cancel.
    @State private var plan: SkillLinkStatus?
    @State private var filter = ""
    @State private var error: String?
    @State private var busy = false
    private var api: APIClient { store.api }
    /// Off-screen renders pass everything in (`--render-agent-tools`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: WorkspaceCapabilities? = nil, link: SkillLinkStatus? = nil, plan: SkillLinkStatus? = nil) {
        _caps = State(initialValue: initial)
        _workspaceId = State(initialValue: initial?.workspaceId)
        _link = State(initialValue: link)
        _plan = State(initialValue: plan)
        snapshot = initial != nil
    }

    var body: some View {
        // Plain stacks, and no ScrollView in a snapshot (it renders blank off screen).
        // Aqua redesign: a `SettingsPage`; the Workspace picker and Rescan are the header's controls.
        SettingsPage(status: SettingsStatusText.make("", "What each coding agent gets, per Workspace."),
                     lead: "What the Workspace agent and Sessions get. By default each gets what its harness loads, except sensitive MCP servers, which Sessions only get once you opt in. Shephrd never edits a harness's own config.",
                     controls: {
                         HStack(spacing: 8) {
                             Text("Workspace").font(Theme.font(12)).foregroundStyle(Theme.text)
                             workspacePicker
                             Button("Rescan") { Task { await load(refresh: true) } }
                                 .disabled(busy || workspaceId == nil)
                                 .help("Read every harness's config again")
                         }
                     }) { content }
        .environment(\.renderingSnapshot, snapshot)
        // A Workspace's matrix loading in, a policy save landing, the link plan opening and closing, the filter.
        .motion(value: caps?.workspaceId)
        .motion(Motion.quick, value: caps?.policy)
        .motion(value: plan != nil)
        .motion(value: link?.linked)
        .motion(value: filter)
        .motion(value: error)
        .motion(Motion.quick, value: busy)
        .task {
            guard !snapshot else { return }
            if workspaceId == nil { workspaceId = store.selectedWorkspaceId ?? store.workspaces.first?.id }
            await loadLink()
        }
        .task(id: workspaceId) { if !snapshot { await load() } }
    }

    /// Segments for a few Workspaces (as the mock), a menu for more.
    @ViewBuilder private var workspacePicker: some View {
        var options: [(value: String?, title: String)] = store.workspaces.map { (Optional($0.id), $0.displayName) }
        // A Workspace the fleet state doesn't list (yet): still name it rather than show a blank picker.
        let _ = { if let id = workspaceId, !store.workspaces.contains(where: { $0.id == id }) { options.append((Optional(id), id)) } }()
        if options.count <= 3 {
            SettingsSegmented("Workspace", selection: $workspaceId, options: options)
        } else {
            SettingsMenuPicker("Workspace", selection: $workspaceId, options: options)
        }
    }

    @ViewBuilder private var content: some View {
            if let c = caps {
                let drift = c.inventory.driftLines()
                if !drift.isEmpty || !c.inventory.errors.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(drift, id: \.self) { line in SettingsNote(text: line + ".") }
                        ForEach(c.inventory.errors, id: \.self) { e in SettingsNotice(text: e) }
                    }
                    .padding(.top, -10)
                }
                SettingsSection(title: "MCP servers", detail: "\(c.inventory.mcps.count)") { mcpSection(c) }
                SettingsSection(title: "Skills", detail: "\(c.inventory.skills.count)", trailing: {
                    if !c.inventory.skills.isEmpty {
                        TextField("Filter \(c.inventory.skills.count) skills", text: $filter).textFieldStyle(.settingsTextField).frame(width: 200)
                    }
                }) { skillSection(c) }
            } else if workspaceId == nil {
                SettingsSection(title: "MCP servers") { SettingsRow(dot: .off, title: "No Workspaces open", tone: Theme.text) }
            } else if error == nil {
                SettingsSection(title: "MCP servers") { SettingsSkeleton(rows: 3) }
            }

            section("Skills for Codex and Devin") { linkSection }

            if let error { SettingsNotice(text: error) }
    }

    // MARK: Sections

    private static let columns: [CapabilityHarness] = [.claude, .codex, .devin]
    /// The matrix's column widths (`.mx`): a harness column, a switch column.
    private static let harnessWidth: CGFloat = 84
    private static let toggleWidth: CGFloat = 70

    private func headerRow(_ first: String = "Name", toggles: [String]) -> some View {
        HStack(spacing: 0) {
            Text(first).frame(maxWidth: .infinity, alignment: .leading)
            ForEach(Self.columns, id: \.self) { h in Text(TabAgentKind.displayName(h.rawValue)).frame(width: Self.harnessWidth) }
            ForEach(toggles, id: \.self) { t in Text(t).frame(width: Self.toggleWidth, alignment: .trailing) }
        }
        .font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
        .padding(.horizontal, SettingsMetrics.rowInsetX).padding(.top, 12).padding(.bottom, 6)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    @ViewBuilder private func mcpSection(_ c: WorkspaceCapabilities) -> some View {
        if c.inventory.mcps.isEmpty {
            SettingsRow(dot: .off, title: "No MCP servers in any harness's config", tone: Theme.text)
        } else {
            headerRow("Server", toggles: ["Allowed", "Sessions"])
            ForEach(c.inventory.mcps.sorted { $0.name < $1.name }) { m in
                SettingsRowFrame(minHeight: 48) {
                HStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(m.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.middle)
                            if m.sensitive { SensitiveTag(reasons: m.sensitiveReasons) }
                        }
                        if m.sensitive {
                            Text(m.sensitiveReasons.map(\.words).joined(separator: " · "))
                                .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(Self.columns, id: \.self) { h in
                        HarnessCellMark(mark: mcpMark(m, h, c.workspaceId)).frame(width: Self.harnessWidth)
                    }
                    policyToggle("Allow \(m.name)", on: !c.policy.mcp.deny.contains(m.name)) { on in
                        var p = c.policy
                        p.mcp.deny = AgentToolsPolicy.set(p.mcp.deny, m.name, present: !on)
                        return p
                    }
                    .frame(width: Self.toggleWidth, alignment: .trailing)
                    Group {
                        if m.sensitive {
                            policyToggle("Sessions may use \(m.name)", on: c.policy.mcp.optIn.contains(m.name)) { on in
                                var p = c.policy
                                p.mcp.optIn = AgentToolsPolicy.set(p.mcp.optIn, m.name, present: on)
                                return p
                            }
                            .disabled(busy || c.policy.mcp.deny.contains(m.name))
                        } else {
                            Text("always").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                        }
                    }
                    .frame(width: Self.toggleWidth, alignment: .trailing)
                }
                }
            }
            legend
            Text("Allowed off hides a server from every orchestrator in this Workspace. Sessions on lets this Workspace's Sessions use a sensitive one (the Workspace agent always can); each opt-in is recorded in the audit log.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 2).padding(.top, 6)
        }
    }

    /// What the marks in a harness column mean (`.legend`).
    private var legend: some View {
        Text("✓ present · off switched off in that agent's config · — missing · ⚠ an agent reported it failed or needs sign-in")
            .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 2).padding(.top, 10)
    }

    @ViewBuilder private func skillSection(_ c: WorkspaceCapabilities) -> some View {
        if c.inventory.skills.isEmpty {
            SettingsRow(dot: .off, title: "No skills in any harness", tone: Theme.text)
        } else {
            headerRow("Skill", toggles: ["Shown"])
            let shown = c.inventory.skills
                .filter { filter.isEmpty || $0.name.localizedCaseInsensitiveContains(filter) }
                .sorted { $0.name < $1.name }
            if shown.isEmpty { SettingsRow(dot: .off, title: "No skill matches \u{201C}\(filter)\u{201D}.", tone: Theme.text) }
            ForEach(shown) { s in
                SettingsRowFrame(minHeight: 44) {
                HStack(spacing: 0) {
                    Text(s.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
                        .lineLimit(1).truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(Self.columns, id: \.self) { h in
                        HarnessCellMark(mark: s.harnesses.value(h) != nil ? .present : .missing).frame(width: Self.harnessWidth)
                    }
                    policyToggle("Show \(s.name)", on: !c.policy.skills.deny.contains(s.name)) { on in
                        var p = c.policy
                        p.skills.deny = AgentToolsPolicy.set(p.skills.deny, s.name, present: !on)
                        return p
                    }
                    .frame(width: Self.toggleWidth, alignment: .trailing)
                }
                }
                .motionTransition(Motion.item)
            }
            Text("A hidden skill isn't offered to this Workspace's orchestrators; its files stay readable.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).padding(.horizontal, 2).padding(.top, 10)
        }
    }

    @ViewBuilder private var linkSection: some View {
        if let plan {
            SettingsRowFrame {
            VStack(alignment: .leading, spacing: 8) {
            if plan.toLink.isEmpty {
                Text("Nothing to link: every Claude skill is already in ~/.agents/skills.").font(Theme.font(13)).foregroundStyle(Theme.text)
            } else {
                Text("This will link \(Fmt.plural(plan.toLink.count, "skill")):").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(plan.toLink) { e in
                        Text("\(Self.tilde(e.target))  →  \(Self.tilde(e.source))")
                            .font(Theme.mono(11)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.middle)
                    }
                }
                .textSelection(.enabled)
            }
            if !plan.skipped.isEmpty {
                Text(verbatim: "Skipped (already in ~/.agents/skills): \(plan.skipped.joined(separator: ", "))")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 6) {
                Spacer()
                Button("Cancel") { self.plan = nil }.disabled(busy)
                if !plan.toLink.isEmpty {
                    Button("Link \(Fmt.plural(plan.toLink.count, "skill"))") { runLink { try await api.linkSkills() } }
                        .buttonStyle(.settingsPrimary).disabled(busy)
                }
            }
            }
            .padding(.vertical, 4)
            }
            .motionTransition(Motion.item)
        } else {
            SettingsRow(dot: link?.linked == true ? .ok : .off,
                        title: link.flatMap { $0.linked ? "Linked \(Fmt.plural($0.made.count, "skill"))" : nil } ?? "Not linked") {
                HStack(spacing: 6) {
                    if link?.linked == true {
                        Button("Unlink…", role: .destructive) { runLink { try await api.unlinkSkills() } }.buttonStyle(.settingsGhost).disabled(busy)
                    }
                    Button(link?.linked == true ? "Link new skills…" : "Link my Claude skills for Codex/Devin…") { showPlan() }
                        .disabled(busy)
                }
            }
            .motionTransition(Motion.item)
        }
        // Verbatim: two `~` in one string literal would render as Markdown strikethrough.
        Text(verbatim: "Codex and Devin read skills from ~/.agents/skills. Linking puts a symlink there for each of your Claude skills (~/.claude/skills), once; nothing is copied or overwritten.")
            .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 2).padding(.top, 10)
    }

    private func policyToggle(_ label: String, on: Bool, _ change: @escaping (Bool) -> WorkspaceCapabilityPolicy) -> some View {
        Toggle(label, isOn: Binding(get: { on }, set: { save(change($0)) }))
            .toggleStyle(.settingsSwitch).labelsHidden().disabled(busy)
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: @escaping () -> C) -> some View {
        SettingsSection(title: title, content: content)
    }

    /// One harness's cell for one MCP server: what its config says, or ⚠ when one of this Workspace's agents of that
    /// harness reported it failed or needing sign-in.
    private func mcpMark(_ m: McpInventoryEntry, _ h: CapabilityHarness, _ wsId: String) -> HarnessCellMark.Mark {
        let reported = store.agentCapabilities.values.filter { $0.workspaceId == wsId && $0.harness == h }
        if reported.contains(where: { $0.mcps.contains { $0.name == m.name && ($0.status == .failed || $0.status == .needsAuth) } }) {
            return .failed
        }
        guard let e = m.harnesses.value(h), e.present else { return .missing }
        return e.enabled ? .present : .off
    }

    static func tilde(_ path: String) -> String { (path as NSString).abbreviatingWithTildeInPath }

    // MARK: Actions

    private func load(refresh: Bool = false) async {
        guard let id = workspaceId else { return }
        do {
            if refresh { _ = try await api.capabilityInventory(refresh: true) }
            let c = try await api.workspaceCapabilities(workspaceId: id)
            guard id == workspaceId else { return }
            caps = c
            error = nil
        } catch {
            self.error = "Couldn't read this Workspace's agent tools: \(error.localizedDescription)"
        }
        // What the Workspace's agents report, for the ⚠ column marks (best effort: a 404 just leaves no marks).
        var panes = [AgentToolsChip.workspaceAgentPane(id)]
        panes += store.workspaces.first { $0.id == id }?.orchestrators.map(\.leadPaneId) ?? []
        for p in panes where store.agentCapabilities[p] == nil {
            if let a = try? await api.agentCapabilities(paneId: p) { store.agentCapabilities[p] = a }
        }
    }

    private func loadLink() async {
        do { link = try await api.skillsLinkPlan() } catch { self.error = error.localizedDescription }
    }

    private func save(_ policy: WorkspaceCapabilityPolicy) {
        guard let id = workspaceId, !snapshot else { return }
        busy = true
        Task {
            do {
                caps = try await api.setWorkspaceCapabilityPolicy(workspaceId: id, policy: policy)
                error = nil
            } catch {
                self.error = "Couldn't save the policy: \(error.localizedDescription)"
            }
            busy = false
        }
    }

    /// Always the plan first: the exact list goes on screen before anything is linked.
    private func showPlan() {
        busy = true
        Task {
            do {
                plan = try await api.skillsLinkPlan()
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }

    private func runLink(_ action: @escaping () async throws -> SkillLinkStatus) {
        guard !snapshot else { return }
        busy = true
        Task {
            do {
                link = try await action()
                plan = nil
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }
}

/// ✓ / off / — / ⚠ in a harness column.
private struct HarnessCellMark: View {
    enum Mark { case present, off, missing, failed }
    var mark: Mark

    var body: some View {
        // Aqua redesign: ink marks in mono (`.mx`); only the failure keeps a colour, small.
        switch mark {
        case .present: Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.textStrong).help("Present").accessibilityLabel("Present")
        case .off: Text("off").font(Theme.mono(12)).foregroundStyle(Theme.text).help("Listed, but switched off in that harness's config")
        case .missing: Text("—").font(Theme.mono(13)).foregroundStyle(Theme.textFaint).help("Missing").accessibilityLabel("Missing")
        case .failed: Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(Theme.warning).help("An agent reported it failed or needs sign-in")
                .accessibilityLabel("Failed or needs sign-in")
        }
    }
}

/// The lock tag on a sensitive MCP server.
private struct SensitiveTag: View {
    var reasons: [SensitiveReason]

    var body: some View {
        Label("sensitive", systemImage: "lock.fill")
            .font(Theme.font(11, .semibold))
            .foregroundStyle(Theme.warning)
            .padding(.horizontal, 8).frame(height: 20)
            .background(Theme.ink3, in: Capsule())
            .help(reasons.map(\.words).joined(separator: "; "))
    }
}

// MARK: - Helpers (pure; AgentToolsTests)

enum AgentToolsPolicy {
    /// `list` with `name` in it or not, sorted, without duplicates.
    static func set(_ list: [String], _ name: String, present: Bool) -> [String] {
        var s = Set(list)
        if present { s.insert(name) } else { s.remove(name) }
        return s.sorted()
    }
}

extension PerHarness {
    func value(_ h: CapabilityHarness) -> T? {
        switch h {
        case .claude: return claude
        case .codex: return codex
        case .devin: return devin
        case .opencode, .unknown: return nil
        }
    }
}

extension SensitiveReason {
    var words: String {
        switch self {
        case .privateData: return "reads private data"
        case .externalWrite: return "writes to an outside service"
        case .holdsSecrets: return "its config holds secrets"
        case .unknown: return "sensitive"
        }
    }
}

extension CapabilityInventory {
    /// Claude MCP servers `harness` doesn't list. Empty when the harness has no config at all (it isn't set up here).
    func missingClaudeMcps(in harness: CapabilityHarness) -> [String] {
        let used = mcps.contains { $0.harnesses.value(harness) != nil } || skills.contains { $0.harnesses.value(harness) != nil }
        guard used else { return [] }
        return mcps.filter { $0.harnesses.claude?.present == true && $0.harnesses.value(harness)?.present != true }.map(\.name).sorted()
    }

    /// "Codex is missing 3 of your Claude MCPs (figma, linear, notion)", one per harness that is.
    func driftLines() -> [String] {
        let claudeCount = mcps.filter { $0.harnesses.claude?.present == true }.count
        return [CapabilityHarness.codex, .devin].compactMap { h in
            let missing = missingClaudeMcps(in: h)
            guard !missing.isEmpty else { return nil }
            let names = missing.prefix(4).joined(separator: ", ") + (missing.count > 4 ? ", …" : "")
            return "\(TabAgentKind.displayName(h.rawValue)) is missing \(missing.count) of your \(claudeCount) Claude MCPs (\(names))"
        }
    }
}

// MARK: - Snapshot

/// `--render-agent-tools <dir>`: Settings → Agent tools and the chat-header popover off screen, from fixture data, then
/// exits. Drawn in a never-shown window with `cacheDisplay`, like `ComposioSnapshot`, so switches render.
@MainActor
enum AgentToolsSnapshot {
    static func fixture(workspaceId: String) -> WorkspaceCapabilities {
        func entry(_ scope: CapabilityScope = .user, _ t: McpTransport = .stdio, enabled: Bool = true) -> McpHarnessEntry {
            McpHarnessEntry(present: true, enabled: enabled, scope: scope, transport: t, command: t == .stdio ? "npx" : nil)
        }
        let mcps = [
            McpInventoryEntry(name: "figma", harnesses: PerHarness(claude: entry(.user, .http), codex: entry(.user, .http), devin: nil), sensitive: false),
            McpInventoryEntry(name: "linear-server", harnesses: PerHarness(claude: entry(.user, .http), codex: nil, devin: nil),
                              sensitive: true, sensitiveReasons: [.externalWrite]),
            McpInventoryEntry(name: "gmail", harnesses: PerHarness(claude: entry(), codex: nil, devin: nil),
                              sensitive: true, sensitiveReasons: [.privateData, .holdsSecrets]),
            McpInventoryEntry(name: "plugin:shephrd:shephrd", harnesses: PerHarness(claude: entry(.plugin), codex: entry(.shephrd), devin: entry(.shephrd)), sensitive: false),
            McpInventoryEntry(name: "railway", harnesses: PerHarness(claude: entry(.user, .http), codex: entry(.user, .http, enabled: false), devin: nil), sensitive: false),
        ]
        let skills = ["fleet-task", "fleet-dispatch", "swiftui-pro", "to-prd", "browse"].map {
            SkillInventoryEntry(name: $0, harnesses: PerHarness(claude: .user, codex: $0 == "browse" ? nil : .user, devin: $0.hasPrefix("fleet") ? .user : nil))
        }
        var policy = WorkspaceCapabilityPolicy()
        policy.mcp.deny = ["railway"]
        policy.mcp.optIn = ["linear-server"]
        policy.skills.deny = ["browse"]
        return WorkspaceCapabilities(workspaceId: workspaceId, policy: policy,
                                     inventory: CapabilityInventory(mcps: mcps, skills: skills, errors: [], builtAt: Date().timeIntervalSince1970 * 1000))
    }

    static func agentFixture(workspaceId: String) -> AgentCapabilities {
        AgentCapabilities(
            paneId: "w1:p1", workspaceId: workspaceId, harness: .claude,
            mcps: [
                AgentMcp(name: "figma", status: .connected, scope: .user),
                AgentMcp(name: "plugin:shephrd:shephrd", status: .connected, scope: .plugin),
                AgentMcp(name: "linear-server", status: .needsAuth, scope: .user),
                AgentMcp(name: "gmail", status: .denied, scope: .user, sensitive: true),
                AgentMcp(name: "railway", status: .denied, scope: .user),
            ],
            skills: ["fleet-task", "fleet-dispatch", "swiftui-pro", "to-prd"].map { AgentSkill(name: $0, scope: .user, enabled: true) }
                + [AgentSkill(name: "browse", scope: .user, enabled: false)],
            pluginErrors: ["plugin posthog: failed to load"],
            observedAt: Date().timeIntervalSince1970 * 1000 - 120_000, source: .live)
    }

    /// The agent from the user's report: 22 MCP servers and 306 skills (`AgentToolsBusyFixture`, shared with the iPhone).
    static func busyAgentFixture(workspaceId: String) -> AgentCapabilities { AgentToolsBusyFixture.agent(workspaceId: workspaceId) }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        let wsId = store.workspaces.first?.id ?? "w1"
        let agent = agentFixture(workspaceId: wsId)
        store.agentCapabilities[agent.paneId] = agent
        let plan = SkillLinkStatus(linked: false, toLink: ["swiftui-pro", "to-prd"].map {
            SkillLinkEntry(name: $0, target: NSHomeDirectory() + "/.agents/skills/\($0)", source: NSHomeDirectory() + "/.claude/skills/\($0)")
        }, skipped: ["fleet-task"], made: [])
        render(AgentToolsSettingsView(initial: fixture(workspaceId: wsId), link: SkillLinkStatus(linked: false), plan: plan).environment(store),
               to: url.appendingPathComponent("agent-tools-settings.png"))
        render(AgentToolsChipPreview(caps: agent).environment(store), to: url.appendingPathComponent("agent-tools-chip.png"))
        render(AgentToolsPopover(caps: agent, policy: fixture(workspaceId: wsId).policy).environment(store),
               to: url.appendingPathComponent("agent-tools-popover.png"))
        // The user's agent: folded (what opens), the problems open, a skill group open, and a search.
        let busy = busyAgentFixture(workspaceId: wsId)
        var policy = WorkspaceCapabilityPolicy()
        policy.skills.deny = ["vercel:deploy"]
        render(AgentToolsPopover(caps: busy, policy: policy).environment(store), to: url.appendingPathComponent("agent-tools-popover-busy.png"))
        render(AgentToolsPopover(caps: busy, policy: policy, open: [AgentToolsPopover.problemsId, "vercel"]).environment(store),
               to: url.appendingPathComponent("agent-tools-popover-busy-open.png"))
        render(AgentToolsPopover(caps: busy, policy: policy, query: "fleet").environment(store),
               to: url.appendingPathComponent("agent-tools-popover-search.png"))
        exit(0)
    }

    private static func render<V: View>(_ view: V, to file: URL) {
        let root = view.background(Theme.sheet).environment(\.colorScheme, SnapshotLook.scheme)
        let host = NSHostingView(rootView: root)
        host.appearance = SnapshotLook.appearance
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = SnapshotLook.appearance
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
    }
}

/// The chip as it sits in a header, for the snapshot (the real one loads its pane's capabilities first).
private struct AgentToolsChipPreview: View {
    var caps: AgentCapabilities
    var body: some View {
        HStack { AgentToolsChip(paneId: caps.paneId) }.padding(12)
    }
}
