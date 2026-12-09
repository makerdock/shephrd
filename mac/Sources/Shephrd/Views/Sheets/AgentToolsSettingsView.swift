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
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: SettingsMetrics.paneWidth)
        .frame(minHeight: 360)
        .task {
            guard !snapshot else { return }
            if workspaceId == nil { workspaceId = store.selectedWorkspaceId ?? store.workspaces.first?.id }
            await loadLink()
        }
        .task(id: workspaceId) { if !snapshot { await load() } }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                Picker("Workspace", selection: $workspaceId) {
                    ForEach(store.workspaces) { w in Text(w.displayName).tag(Optional(w.id)) }
                    // A Workspace the fleet state doesn't list (yet): still name it rather than show a blank picker.
                    if let id = workspaceId, !store.workspaces.contains(where: { $0.id == id }) { Text(id).tag(Optional(id)) }
                }
                .frame(maxWidth: 320)
                Spacer()
                Button { Task { await load(refresh: true) } } label: { Label("Rescan", systemImage: "arrow.clockwise") }
                    .disabled(busy || workspaceId == nil)
                    .help("Read every harness's config again")
            }
            Text("What the Workspace agent and Sessions get. By default each gets what its harness loads, except sensitive MCP servers, which Sessions only get once you opt in. Shephrd never edits a harness's own config.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)

            if let c = caps {
                ForEach(c.inventory.driftLines(), id: \.self) { line in
                    Label(line, systemImage: "arrow.left.arrow.right")
                        .font(.callout)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                }
                ForEach(c.inventory.errors, id: \.self) { e in
                    Label(e, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).font(.caption)
                }
                section("MCP servers · \(c.inventory.mcps.count)") { mcpSection(c) }
                section("Skills · \(c.inventory.skills.count)") { skillSection(c) }
            } else if workspaceId == nil {
                Text("No Workspaces open.").foregroundStyle(.secondary)
            } else if error == nil {
                ProgressView().controlSize(.small)
            }

            section("Skills for Codex and Devin") { linkSection }

            if let error {
                Text(error).foregroundStyle(.red).font(.caption).textSelection(.enabled)
            }
        }
        .padding(20)
    }

    // MARK: Sections

    private static let columns: [CapabilityHarness] = [.claude, .codex, .devin]

    private func headerRow(toggles: [String]) -> some View {
        HStack(spacing: 0) {
            Text("Name").frame(maxWidth: .infinity, alignment: .leading)
            ForEach(Self.columns, id: \.self) { h in Text(h.rawValue.capitalized).frame(width: 58) }
            ForEach(toggles, id: \.self) { t in Text(t).frame(width: 76) }
        }
        .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
    }

    @ViewBuilder private func mcpSection(_ c: WorkspaceCapabilities) -> some View {
        if c.inventory.mcps.isEmpty {
            Text("No MCP servers in any harness's config.").foregroundStyle(.secondary)
        } else {
            headerRow(toggles: ["Allowed", "Sessions"])
            ForEach(c.inventory.mcps.sorted { $0.name < $1.name }) { m in
                HStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(m.name).lineLimit(1).truncationMode(.middle)
                            if m.sensitive { SensitiveTag(reasons: m.sensitiveReasons) }
                        }
                        if m.sensitive {
                            Text(m.sensitiveReasons.map(\.words).joined(separator: " · "))
                                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(Self.columns, id: \.self) { h in
                        HarnessCellMark(mark: mcpMark(m, h, c.workspaceId)).frame(width: 58)
                    }
                    policyToggle("Allow \(m.name)", on: !c.policy.mcp.deny.contains(m.name)) { on in
                        var p = c.policy
                        p.mcp.deny = AgentToolsPolicy.set(p.mcp.deny, m.name, present: !on)
                        return p
                    }
                    .frame(width: 76)
                    Group {
                        if m.sensitive {
                            policyToggle("Sessions may use \(m.name)", on: c.policy.mcp.optIn.contains(m.name)) { on in
                                var p = c.policy
                                p.mcp.optIn = AgentToolsPolicy.set(p.mcp.optIn, m.name, present: on)
                                return p
                            }
                            .disabled(busy || c.policy.mcp.deny.contains(m.name))
                        } else {
                            Text("always").font(.caption).foregroundStyle(.tertiary)
                        }
                    }
                    .frame(width: 76)
                }
            }
            Text("Allowed off hides a server from every orchestrator in this Workspace. Sessions on lets this Workspace's Sessions use a sensitive one (the Workspace agent always can); each opt-in is recorded in the audit log.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private func skillSection(_ c: WorkspaceCapabilities) -> some View {
        if c.inventory.skills.isEmpty {
            Text("No skills in any harness.").foregroundStyle(.secondary)
        } else {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Filter \(c.inventory.skills.count) skills", text: $filter).textFieldStyle(.roundedBorder)
            }
            headerRow(toggles: ["Shown"])
            let shown = c.inventory.skills
                .filter { filter.isEmpty || $0.name.localizedCaseInsensitiveContains(filter) }
                .sorted { $0.name < $1.name }
            if shown.isEmpty { Text("No skill matches \u{201C}\(filter)\u{201D}.").foregroundStyle(.secondary) }
            ForEach(shown) { s in
                HStack(spacing: 0) {
                    Text(s.name).lineLimit(1).truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(Self.columns, id: \.self) { h in
                        HarnessCellMark(mark: s.harnesses.value(h) != nil ? .present : .missing).frame(width: 58)
                    }
                    policyToggle("Show \(s.name)", on: !c.policy.skills.deny.contains(s.name)) { on in
                        var p = c.policy
                        p.skills.deny = AgentToolsPolicy.set(p.skills.deny, s.name, present: !on)
                        return p
                    }
                    .frame(width: 76)
                }
            }
            Text("A hidden skill isn't offered to this Workspace's orchestrators; its files stay readable.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var linkSection: some View {
        // Verbatim: two `~` in one string literal would render as Markdown strikethrough.
        Text(verbatim: "Codex and Devin read skills from ~/.agents/skills. Linking puts a symlink there for each of your Claude skills (~/.claude/skills), once; nothing is copied or overwritten.")
            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        if let plan {
            if plan.toLink.isEmpty {
                Text("Nothing to link: every Claude skill is already in ~/.agents/skills.").foregroundStyle(.secondary)
            } else {
                Text("This will link \(Fmt.plural(plan.toLink.count, "skill")):").font(.callout.weight(.medium))
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(plan.toLink) { e in
                        Text("\(Self.tilde(e.target))  →  \(Self.tilde(e.source))")
                            .font(.system(size: 11, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                    }
                }
                .textSelection(.enabled)
            }
            if !plan.skipped.isEmpty {
                Text(verbatim: "Skipped (already in ~/.agents/skills): \(plan.skipped.joined(separator: ", "))")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button("Cancel") { self.plan = nil }.disabled(busy)
                if !plan.toLink.isEmpty {
                    Button("Link \(Fmt.plural(plan.toLink.count, "skill"))") { runLink { try await api.linkSkills() } }
                        .buttonStyle(.borderedProminent).disabled(busy)
                }
            }
        } else {
            HStack {
                if let link, link.linked {
                    Label("Linked \(Fmt.plural(link.made.count, "skill"))", systemImage: "link").foregroundStyle(.green)
                } else {
                    Text("Not linked").foregroundStyle(.secondary)
                }
                Spacer()
                if link?.linked == true {
                    Button("Unlink", role: .destructive) { runLink { try await api.unlinkSkills() } }.disabled(busy)
                }
                Button(link?.linked == true ? "Link new skills…" : "Link my Claude skills for Codex/Devin…") { showPlan() }
                    .disabled(busy)
            }
        }
    }

    private func policyToggle(_ label: String, on: Bool, _ change: @escaping (Bool) -> WorkspaceCapabilityPolicy) -> some View {
        Toggle(label, isOn: Binding(get: { on }, set: { save(change($0)) }))
            .toggleStyle(.switch).controlSize(.mini).labelsHidden().disabled(busy)
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.headline)
            VStack(alignment: .leading, spacing: 8) { content() }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
        }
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
        switch mark {
        case .present: Image(systemName: "checkmark").foregroundStyle(.green).help("Present")
        case .off: Text("off").font(.caption).foregroundStyle(.secondary).help("Listed, but switched off in that harness's config")
        case .missing: Text("—").foregroundStyle(.tertiary).help("Missing")
        case .failed: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).help("An agent reported it failed or needs sign-in")
        }
    }
}

/// The lock tag on a sensitive MCP server.
private struct SensitiveTag: View {
    var reasons: [SensitiveReason]

    var body: some View {
        Label("sensitive", systemImage: "lock.fill")
            .font(.caption2.weight(.medium))
            .foregroundStyle(.orange)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Color.orange.opacity(0.14), in: Capsule())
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
        let root = view.background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: .darkAqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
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
