import SwiftUI

// Agent tools on the phone (docs/API.md "Agent tools"): which MCP servers and skills an agent has, from the chip on its
// chat, and the Workspace's policy over them. Reads go through the allowlisted GETs; the policy PUT needs a
// `full`-scope device (the phone is paired with `phone` scope, so on it the switches are shown read-only).
// The wire types are the Mac's `Models/Capabilities.swift`, compiled in (project.yml).

// MARK: - Store

extension MobileStore {
    /// The pane id the server knows a Workspace agent by.
    static func workspaceAgentPane(_ workspaceId: String) -> String { "workspace-agent:\(workspaceId)" }

    /// Reads one agent's capabilities (`GET /api/agents/:paneId/capabilities`) into `capabilities`; SSE `capabilities`
    /// keeps it live afterwards. A failure leaves what was there (an older server without the route: no chip).
    func loadAgentCapabilities(_ paneId: String) async {
        guard let client else { return }
        do {
            let c = try await client.agentCapabilities(paneId)
            guard isCurrent(client), capabilities[paneId] != c else { return }
            capabilities[paneId] = c
        } catch {
            // Quiet: the chip just doesn't show. A cancelled read (the page swiped away) is not an error either.
        }
    }
}

// MARK: - Display helpers

extension AgentMcpStatus {
    var phonePhrase: String {
        switch self {
        case .connected: return "Connected"
        case .failed: return "Failed"
        case .needsAuth: return "Needs sign-in"
        case .pending: return "Starting"
        case .denied: return "Off"
        case .configured: return "Configured"
        case .unknown: return "Unknown"
        }
    }

    var phoneColor: Color {
        switch self {
        case .connected: return Theme.done
        case .failed: return Theme.destructive
        case .needsAuth: return Theme.needsText
        case .pending: return Theme.working
        case .denied, .configured, .unknown: return Theme.text3
        }
    }

    /// Something the user may want to look at.
    var phoneIsProblem: Bool { self == .failed || self == .needsAuth }
}

extension CapabilityScope {
    var phoneLabel: String {
        switch self {
        case .user: return "User"
        case .project: return "Project"
        case .plugin: return "Plugin"
        case .shephrd: return "Shephrd"
        case .composio: return "Composio"
        case .claudeai: return "claude.ai"
        case .unknown: return "Other"
        }
    }
}

extension CapabilityHarness {
    var phoneLabel: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .devin: return "Devin"
        case .opencode: return "OpenCode"
        case .unknown: return "Unknown harness"
        }
    }
}

extension SensitiveReason {
    var phoneLabel: String {
        switch self {
        case .privateData: return "Reads private data"
        case .externalWrite: return "Writes to outside services"
        case .holdsSecrets: return "Holds secrets"
        case .unknown: return "Sensitive"
        }
    }
}

extension AgentCapabilities {
    /// MCP servers the agent can use now (not denied).
    var phoneActiveMcps: [AgentMcp] { mcps.filter { $0.status != .denied } }
    var phoneEnabledSkills: [AgentSkill] { skills.filter(\.enabled) }
    var phoneHasProblem: Bool { mcps.contains(where: \.isProblem) || !pluginErrors.isEmpty }
}

// MARK: - Chip

/// The chip on an agent's chat (`ChatView`, above the transcript): "5 MCPs · 40 skills", amber when a server failed or
/// needs sign-in. Tap → `AgentToolsSheet`. Hidden until the server has answered (an older server: never).
/// Aqua redesign: an outlined capsule; with a problem it is the aqua fill (it waits on you), not amber.
struct AgentToolsChip: View {
    @Environment(MobileStore.self) private var store
    let paneId: String
    let workspaceId: String
    let agentName: String
    @State private var showing = false

    var body: some View {
        Group {
            if let caps = store.capabilities[paneId] {
                Button { showing = true } label: {
                    HStack(spacing: 5) {
                        Image(systemName: caps.phoneHasProblem ? "exclamationmark.triangle.fill" : "wrench.and.screwdriver")
                            .font(Theme.font(11, .semibold))
                        Text("\(caps.phoneActiveMcps.count) MCP\(caps.phoneActiveMcps.count == 1 ? "" : "s") · \(caps.phoneEnabledSkills.count) skill\(caps.phoneEnabledSkills.count == 1 ? "" : "s")")
                            .font(Theme.text(.caption, .semibold)).lineLimit(1)
                    }
                    .foregroundStyle(caps.phoneHasProblem ? Theme.onNeeds : Theme.text2)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 26)
                    .background(caps.phoneHasProblem ? Theme.needs : Color.clear, in: Capsule())
                    .overlay(Capsule().strokeBorder(caps.phoneHasProblem ? Color.clear : Theme.line, lineWidth: 1))
                    .contentTransition(.numericText())
                    .motion(Motion.quick, value: caps.phoneHasProblem)
                }
                .buttonStyle(.plain)
                .motionTransition(Motion.item)
                .accessibilityLabel("Agent tools: \(caps.phoneActiveMcps.count) MCP servers, \(caps.phoneEnabledSkills.count) skills\(caps.phoneHasProblem ? ", something needs attention" : "")")
                .accessibilityHint("Shows this agent's MCP servers and skills")
            }
        }
        .motion(value: store.capabilities[paneId] == nil)
        .task(id: paneId) { await store.loadAgentCapabilities(paneId) }
        .sheet(isPresented: $showing) {
            NavigationStack { AgentToolsSheet(paneId: paneId, workspaceId: workspaceId, agentName: agentName) }
                .presentationDetents([.medium, .large])
        }
    }
}

// MARK: - One agent's list

/// What one agent has, live from SSE `capabilities` (through `MobileStore.capabilities`), laid out by the shared
/// `AgentToolsDigest` like the Mac popover (after T3 Code): problems fold into one line ("2 need sign-in · 4 failed"),
/// working servers are the list, claude.ai connectors never connected and servers turned off fold away, and skills
/// come grouped by source, each group folded. `.searchable` covers servers and skills.
///
/// Each server, skill and skill group has a switch over the Workspace's policy (`AgentToolsSwitch`), saved at once with
/// one PUT, but only on a `full`-scope device (`GET /api/lan/me`): a phone pairs with `phone` scope, so there the rows
/// show the state in words and one line says why (`WorkspaceAgentToolsView.readOnlyReason`).
struct AgentToolsSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let paneId: String
    let workspaceId: String
    let agentName: String
    /// DEBUG `-agentToolsFixture`: shown instead of the store's entry and the server's inventory (no server read).
    var fixture: AgentCapabilities? = nil
    var fixtureWorkspace: WorkspaceCapabilities? = nil
    /// Folds open from the start (DEBUG fixtures, for screenshots).
    var initiallyOpen: Set<String> = []
    /// The device scope a fixture pretends to have (`full` draws the switches; nothing saves without a server).
    var fixtureScope = LanScope.phone
    /// A search typed from the start (DEBUG fixtures, for screenshots).
    var initialQuery = ""
    /// The Workspace's inventory and policy: the Sensitive tag and its reasons (an agent's own list only marks
    /// sensitive servers that are off), and the switches.
    @State private var workspace: WorkspaceCapabilities?
    /// `LanMe.scope`; nil until read, and an unreadable one counts as `phone`.
    @State private var scope: String?
    @State private var query = ""
    @State private var open: Set<String> = []
    @State private var saving = false
    @State private var error: String?

    private var policy: WorkspaceCapabilityPolicy? { workspace?.policy }
    private var editable: Bool { scope == LanScope.full && policy != nil && !saving }

    private func sensitiveReasons(_ name: String) -> [SensitiveReason]? {
        guard let e = workspace?.inventory.mcps.first(where: { $0.name == name }), e.sensitive else { return nil }
        return e.sensitiveReasons
    }

    var body: some View {
        let caps = fixture ?? store.capabilities[paneId]
        List {
            if let caps {
                let d = AgentToolsDigest(caps, query: query)
                Section {
                    Text("\(caps.harness.phoneLabel) · \(caps.source == .live ? "reported by the agent" : "from its launch settings") · \(Date(timeIntervalSince1970: caps.observedAt / 1000).formatted(.relative(presentation: .named)))")
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                    if workspace != nil, scope != nil, scope != LanScope.full {
                        Label(WorkspaceAgentToolsView.readOnlyReason, systemImage: "lock").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                    }
                    if let error { Label(error, systemImage: "exclamationmark.triangle").font(Theme.text(.footnote)).foregroundStyle(Theme.destructive) }
                    if saving { Text("Saving…").font(Theme.text(.footnote)).foregroundStyle(Theme.text3).transition(.opacity) }
                    if let policy, AgentToolsSwitch.pendingRestart(caps, policy) {
                        Label("Changes reach this agent on its next start.", systemImage: "arrow.clockwise").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                    }
                }
                .listRowBackground(Color.clear)

                if let line = d.problemLine {
                    Section {
                        fold("~problems") {
                            ForEach(d.problems) { m in mcpRow(m) }
                            ForEach(Array(d.pluginErrors.enumerated()), id: \.offset) { _, e in
                                Text(e).font(Theme.text(.caption)).foregroundStyle(Theme.text2)
                            }
                            if d.problems.contains(where: { $0.status == .needsAuth }) {
                                Text("Sign in from a Claude Code terminal with /mcp on the Mac.").font(Theme.text(.caption)).foregroundStyle(Theme.text3)
                            }
                        } label: {
                            Label(line, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Theme.needsText).font(Theme.text(.subheadline, .semibold))
                        }
                    }
                    .listRowBackground(Color.clear)
                }

                if d.hasServerSection {
                    Section {
                        ForEach(d.active) { m in mcpRow(m) }
                        if !d.notConnected.isEmpty {
                            fold("~not-connected") {
                                ForEach(d.notConnected) { m in mcpRow(m) }
                            } label: {
                                Label("claude.ai connectors not connected · \(d.notConnected.count)", systemImage: "link").font(Theme.text(.subheadline))
                            }
                        }
                        if !d.off.isEmpty {
                            fold("~off") {
                                ForEach(d.off) { m in mcpRow(m) }
                            } label: {
                                Label("Off · \(d.off.count)", systemImage: "nosign").font(Theme.text(.subheadline))
                            }
                        }
                    } header: {
                        Text("MCP servers · \(d.active.count)")
                    }
                    .listRowBackground(Color.clear)
                }

                if !d.skillGroups.isEmpty {
                    Section {
                        ForEach(d.skillGroups) { g in
                            fold(g.id) {
                                ForEach(g.skills) { s in skillRow(s) }
                            } label: {
                                groupLabel(g)
                            }
                        }
                    } header: {
                        Text("Skills · \(count(shown(d.skillGroups.flatMap(\.skills)), of: d.skillCount))")
                    }
                    .listRowBackground(Color.clear)
                }

                if d.isEmpty {
                    Text(query.isEmpty ? "No MCP servers or skills." : "Nothing matches \u{201C}\(query)\u{201D}.")
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text2).listRowBackground(Color.clear)
                }
            } else {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }

            Section {
                NavigationLink {
                    WorkspaceAgentToolsView(workspaceId: workspaceId, fixture: fixtureWorkspace)
                } label: {
                    Label("Workspace agent tools", systemImage: "slider.horizontal.3")
                }
            } footer: {
                Text("Sensitive servers for Sessions, and every harness's list. Switches apply to every agent in this Workspace.")
            }
            .listRowBackground(Color.clear)
        }
        .settingsList()
        // Folds opening, the list arriving or narrowing to a search, a save starting, landing or failing.
        .motion(value: open)
        .motion(value: query)
        .motion(value: caps == nil)
        .motion(value: saving)
        .motion(value: error)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search servers and skills")
        .navigationTitle(agentName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        .refreshable { if fixture == nil { await store.loadAgentCapabilities(paneId) }; await loadWorkspace() }
        .task {
            open = initiallyOpen
            if !initialQuery.isEmpty { query = initialQuery }
            await loadWorkspace()
        }
    }

    /// A folded group: open when tapped, or while a search is on (only matches are left in it).
    private func fold<C: View, L: View>(_ id: String, @ViewBuilder _ content: @escaping () -> C,
                                        @ViewBuilder label: @escaping () -> L) -> some View {
        DisclosureGroup(isExpanded: Binding(get: { open.contains(id) || !query.isEmpty },
                                            set: { if $0 { open.insert(id) } else { open.remove(id) } })) {
            content()
        } label: {
            label()
        }
    }

    private func groupLabel(_ g: AgentToolsDigest.SkillGroup) -> some View {
        HStack(spacing: 8) {
            Label(g.title, systemImage: g.id == AgentToolsDigest.SkillGroup.personal ? "person" : "shippingbox")
                .foregroundStyle(Theme.text).lineLimit(1)
            Text(count(shown(g.skills), of: g.skills.count)).font(Theme.text(.footnote)).foregroundStyle(Theme.text3).monospacedDigit()
            Spacer(minLength: 4)
            if scope == LanScope.full, let policy {
                Toggle("Show the \(g.title) skills", isOn: Binding(get: { AgentToolsSwitch.isOn(g, policy) },
                                                                    set: { on in change { AgentToolsSwitch.setting(g.skills, on: on, in: $0) } }))
                    .labelsHidden().disabled(!editable)
            }
        }
    }

    private func mcpRow(_ m: AgentMcp) -> some View {
        let reasons = sensitiveReasons(m.name)
        return HStack(spacing: 8) {
            // A dot only when something is off-normal: twelve green dots on connected servers say nothing.
            Circle().fill(m.isProblem ? m.status.phoneColor : Theme.text3).frame(width: 7, height: 7)
                .opacity(m.status == .connected ? 0 : 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(m.name).foregroundStyle(m.status == .denied ? Theme.text3 : Theme.text).lineLimit(1).truncationMode(.middle)
                let detail = mcpDetail(m, reasons: reasons)
                if !detail.isEmpty { Text(detail).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(2) }
            }
            Spacer(minLength: 4)
            if reasons != nil || m.sensitive == true { Pill(text: "Sensitive", color: .secondary, systemImage: "lock") }
            if scope == LanScope.full, let policy {
                Toggle("Use \(m.name)", isOn: Binding(get: { AgentToolsSwitch.isOn(m, policy) },
                                                      set: { on in change { AgentToolsSwitch.setting(m, on: on, in: $0) } }))
                    .labelsHidden().disabled(!editable)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// The row's second line: the status when it isn't plain "connected", why a server is off, or a sensitive one's reasons.
    private func mcpDetail(_ m: AgentMcp, reasons: [SensitiveReason]?) -> String {
        switch m.status {
        case .denied: return m.sensitive == true ? "Off for Sessions until the Workspace allows it" : "Off in this Workspace"
        case .connected: return reasons.map { $0.map(\.phoneLabel).joined(separator: ", ") } ?? ""
        case .needsAuth where m.isClaudeAiConnector: return "Connect it at claude.ai"
        default: return m.status.phonePhrase
        }
    }

    private func skillRow(_ s: AgentSkill) -> some View {
        let on = policy.map { AgentToolsSwitch.isOn(s, $0) } ?? s.enabled
        return HStack {
            Text(AgentToolsDigest.shortName(s)).foregroundStyle(on ? Theme.text : Theme.text3).lineLimit(1).truncationMode(.middle)
            Spacer()
            if scope == LanScope.full, policy != nil {
                Toggle("Show \(s.name)", isOn: Binding(get: { on }, set: { v in change { AgentToolsSwitch.setting([s], on: v, in: $0) } }))
                    .labelsHidden().disabled(!editable)
            } else if !on {
                Text("Hidden").font(Theme.text(.caption)).foregroundStyle(Theme.text3)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// Skills shown: by the policy once read (so counts follow the switches), else as the agent reported.
    private func shown(_ skills: [AgentSkill]) -> Int {
        guard let policy else { return skills.filter(\.enabled).count }
        return skills.filter { AgentToolsSwitch.isOn($0, policy) }.count
    }

    private func count(_ on: Int, of total: Int) -> String { on == total ? "\(total)" : "\(on) of \(total)" }

    /// Applies `edit` at once and PUTs the whole policy; a failure puts the old one back and says why.
    private func change(_ edit: (WorkspaceCapabilityPolicy) -> WorkspaceCapabilityPolicy) {
        guard editable, let w = workspace, let client = store.client else { return }
        let after = edit(w.policy)
        guard after != w.policy else { return }
        workspace?.policy = after
        saving = true
        Task {
            defer { saving = false }
            do {
                let saved = try await client.saveWorkspaceCapabilities(workspaceId, after)
                guard store.isCurrent(client) else { return }
                workspace = saved
                error = nil
            } catch {
                workspace = w
                self.error = "Couldn't save: \(error.localizedDescription)"
            }
        }
    }

    private func loadWorkspace() async {
        if let fixtureWorkspace { workspace = fixtureWorkspace; scope = fixtureScope; return }
        guard let client = store.client else { return }
        async let me = try? client.me()
        if let w = try? await client.workspaceCapabilities(workspaceId), store.isCurrent(client) { workspace = w }
        scope = (await me)?.scope ?? LanScope.phone
    }
}

// MARK: - The Workspace's policy

/// The Workspace's Agent tools policy: per MCP server Deny (hidden from every orchestrator here) and, for a sensitive
/// one, Allow for Sessions (`optIn`); per skill Hide. Saved with one `PUT /api/workspaces/:id/capabilities`, and only
/// offered when the device has `full` scope (`GET /api/lan/me`); otherwise every switch is disabled with one line saying why.
struct WorkspaceAgentToolsView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    /// DEBUG `-agentToolsFixture`: this policy and inventory, in `phone` scope (read-only), with no server read.
    var fixture: WorkspaceCapabilities? = nil
    @State private var loaded: WorkspaceCapabilities?
    @State private var draft = WorkspaceCapabilityPolicy()
    /// `LanMe.scope`; nil until read, and an unreadable one counts as `phone`.
    @State private var scope: String?
    @State private var saving = false
    @State private var error: String?
    @State private var skillSearch = ""

    static let readOnlyReason = "Read-only on this phone: changing Agent tools needs a full-access device. Change them on the Mac."

    private var editable: Bool { scope == LanScope.full && loaded != nil && !saving }
    private var changed: Bool { loaded.map { $0.policy != draft } ?? false }

    var body: some View {
        List {
            // Aqua: the status sentence under the large title.
            SettingsLede(text: loaded.map { "\($0.inventory.mcps.count) MCP server\($0.inventory.mcps.count == 1 ? "" : "s"), \(draft.mcp.deny.count) denied. \(draft.skills.deny.count) skill\(draft.skills.deny.count == 1 ? "" : "s") hidden." } ?? "4 MCP servers, 0 denied. 0 skills hidden.",
                         needs: changed ? "Not saved yet." : nil, saving: saving, loaded: loaded != nil)
                .listRowBackground(Color.clear).listRowSeparator(.hidden)
            if loaded != nil, let scope, scope != LanScope.full {
                Label(Self.readOnlyReason, systemImage: "lock")
                    .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                    .listRowBackground(Color.clear)
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.text(.footnote)).foregroundStyle(Theme.destructive)
                    .listRowBackground(Color.clear)
            }
            if let w = loaded {
                if !w.inventory.errors.isEmpty {
                    Section("Couldn't read") {
                        ForEach(Array(w.inventory.errors.enumerated()), id: \.offset) { _, e in
                            Text(e).font(Theme.text(.caption)).foregroundStyle(Theme.text2)
                        }
                    }
                    .listRowBackground(Color.clear)
                }
                Section {
                    if w.inventory.mcps.isEmpty { Text("No MCP servers configured.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2) }
                    ForEach(w.inventory.mcps.sorted { $0.name < $1.name }) { m in mcpRow(m) }
                } header: {
                    Text("MCP servers")
                } footer: {
                    Text("Deny hides a server from every agent in this Workspace. Sensitive servers are off for Sessions until allowed.")
                }
                .listRowBackground(Color.clear)

                Section {
                    let q = skillSearch.trimmingCharacters(in: .whitespaces).lowercased()
                    let skills = w.inventory.skills.filter { q.isEmpty || $0.name.lowercased().contains(q) }.sorted { $0.name < $1.name }
                    TextField("Filter skills", text: $skillSearch).textInputAutocapitalization(.never).autocorrectionDisabled()
                    if skills.isEmpty { Text("No skills.").font(Theme.text(.footnote)).foregroundStyle(Theme.text2) }
                    ForEach(skills) { s in
                        Toggle(isOn: binding(\.skills.deny, s.name)) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(s.name).lineLimit(1).truncationMode(.middle)
                                Text(s.harnesses.present.map(\.harness.phoneLabel).joined(separator: ", ")).font(Theme.text(.caption)).foregroundStyle(Theme.text3)
                            }
                        }
                        .disabled(!editable)
                        .accessibilityLabel("Hide \(s.name)")
                    }
                } header: {
                    Text("Skills · switch on to hide")
                } footer: {
                    Text("A hidden skill isn't offered to the agents; its files stay readable.")
                }
                .listRowBackground(Color.clear)
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .settingsList()
        // The inventory arriving, the skill filter, a save starting, landing or failing.
        .motion(value: loaded == nil)
        .motion(value: skillSearch)
        .motion(value: saving)
        .motion(value: error)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Agent tools")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            // Only a device that can save gets a Save button at all.
            if scope == LanScope.full {
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { save() }.disabled(!changed) }
                }
            }
        }
        .refreshable { await load() }
        .task { await load() }
    }

    private func mcpRow(_ m: McpInventoryEntry) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(m.name).fontWeight(.semibold).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if m.sensitive { Pill(text: "Sensitive", color: .secondary, systemImage: "lock") }
            }
            Text((m.harnesses.present.map(\.harness.phoneLabel) + m.sensitiveReasons.map(\.phoneLabel)).joined(separator: " · "))
                .font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(2)
            Toggle("Deny", isOn: binding(\.mcp.deny, m.name))
                .disabled(!editable)
                .accessibilityLabel("Deny \(m.name)")
            if m.sensitive {
                Toggle("Allow for Sessions", isOn: binding(\.mcp.optIn, m.name))
                    .disabled(!editable || draft.mcp.deny.contains(m.name))
                    .accessibilityLabel("Allow \(m.name) for Sessions")
            }
        }
        .font(Theme.text(.subheadline))
    }

    /// A switch over "this name is in that list" of the draft policy.
    private func binding(_ list: WritableKeyPath<WorkspaceCapabilityPolicy, [String]>, _ name: String) -> Binding<Bool> {
        Binding(
            get: { draft[keyPath: list].contains(name) },
            set: { on in
                guard editable else { return }
                draft[keyPath: list].removeAll { $0 == name }
                if on { draft[keyPath: list].append(name) }
            }
        )
    }

    private func load() async {
        if let fixture {
            loaded = fixture
            draft = fixture.policy
            scope = LanScope.phone
            return
        }
        guard let client = store.client else { return }
        async let me = try? client.me()
        do {
            let w = try await client.workspaceCapabilities(workspaceId)
            guard store.isCurrent(client) else { return }
            // An edit in progress survives a refresh only if nothing was loaded before.
            if loaded == nil || !changed { draft = w.policy }
            loaded = w
            error = nil
        } catch {
            if store.isCurrent(client) { self.error = error.localizedDescription }
        }
        let reply = await me
        scope = reply?.scope ?? LanScope.phone
    }

    private func save() {
        guard editable, let client = store.client else { return }
        saving = true
        let policy = draft
        Task {
            defer { saving = false }
            do {
                let w = try await client.saveWorkspaceCapabilities(workspaceId, policy)
                guard store.isCurrent(client) else { return }
                loaded = w
                draft = w.policy
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

#if DEBUG
// MARK: - Fixture

/// `-agentToolsFixture [list|policy|busy|busy-open]`: the Agent tools list (default) or the Workspace toggles on made-up
/// data, in `phone` scope (so the switches are read-only, as on a real phone), with no server. For simulator screenshots.
/// The list is a sheet over a stand-in chat page with the chip; `policy` pushes straight to the toggles. `busy` is the
/// user's agent (`AgentToolsBusyFixture`: 22 servers, 306 skills) in `full` scope, so the switches show; `busy-open`
/// opens the problems and the vercel skills; `busy-search` searches "vercel".
struct AgentToolsFixtureScreen: View {
    @State private var showing = true

    private static var mode: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-agentToolsFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "list"
    }

    var body: some View {
        if Self.mode == "policy" {
            NavigationStack { WorkspaceAgentToolsView(workspaceId: "wA", fixture: AgentToolsFixtures.workspace) }
        } else {
            NavigationStack {
                VStack(alignment: .leading) {
                    Button { showing = true } label: {
                        Label("\(AgentToolsFixtures.agent.phoneActiveMcps.count) MCPs · \(AgentToolsFixtures.agent.phoneEnabledSkills.count) skills",
                              systemImage: "exclamationmark.triangle.fill")
                            .font(Theme.text(.caption, .semibold)).foregroundStyle(Theme.onNeeds)
                            .padding(.horizontal, 10).frame(minHeight: 26)
                            .background(Theme.needs, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.bg.ignoresSafeArea())
                .navigationTitle("lumen-app")
                .navigationBarTitleDisplayMode(.inline)
            }
            .sheet(isPresented: $showing) {
                NavigationStack {
                    if Self.mode.hasPrefix("busy") {
                        AgentToolsSheet(paneId: "workspace-agent:wA", workspaceId: "wA", agentName: "Workspace agent",
                                        fixture: AgentToolsBusyFixture.agent(workspaceId: "wA"), fixtureWorkspace: AgentToolsFixtures.busyWorkspace,
                                        initiallyOpen: Self.mode == "busy-open" ? ["~problems", "vercel"] : [], fixtureScope: LanScope.full,
                                        initialQuery: Self.mode == "busy-search" ? "vercel" : "")
                    } else {
                        AgentToolsSheet(paneId: "workspace-agent:wA", workspaceId: "wA", agentName: "Workspace agent",
                                        fixture: AgentToolsFixtures.agent, fixtureWorkspace: AgentToolsFixtures.workspace)
                    }
                }
                .presentationDetents(Self.mode.hasPrefix("busy") ? [.large] : [.medium, .large])
            }
        }
    }
}

/// Made-up capabilities: connected, failed, needs sign-in, denied by the Workspace and one sensitive server off for
/// Sessions; skills with one hidden. Decoded from JSON, so they go through the same lenient decoding as the wire.
enum AgentToolsFixtures {
    private static let now = Date().timeIntervalSince1970 * 1000

    static let agent: AgentCapabilities = decode("""
    {"paneId":"workspace-agent:wA","workspaceId":"wA","harness":"claude","source":"live","observedAt":\(now - 120_000),
     "mcps":[
      {"name":"plugin:shephrd:shephrd","status":"connected","scope":"plugin"},
      {"name":"linear-server","status":"connected","scope":"user"},
      {"name":"figma","status":"needs-auth","scope":"user"},
      {"name":"railway","status":"failed","scope":"user"},
      {"name":"posthog","status":"pending","scope":"plugin"},
      {"name":"gmail","status":"denied","scope":"composio","sensitive":true},
      {"name":"granola","status":"denied","scope":"user"}
     ],
     "skills":[
      {"name":"fleet-task","scope":"user","enabled":true},
      {"name":"code-review","scope":"user","enabled":true},
      {"name":"shephrd:shephrd-project","scope":"plugin","enabled":true},
      {"name":"swiftui-pro","scope":"user","enabled":true},
      {"name":"cold-email","scope":"user","enabled":false}
     ],
     "pluginErrors":["posthog: plugin manifest could not be read"]}
    """)

    static let workspace: WorkspaceCapabilities = decode("""
    {"workspaceId":"wA",
     "policy":{"mcp":{"deny":["granola"],"optIn":[]},"skills":{"deny":["cold-email"]}},
     "inventory":{"builtAt":\(now),"errors":[],
      "mcps":[
       {"name":"plugin:shephrd:shephrd","harnesses":{"claude":{"present":true,"enabled":true,"scope":"plugin","transport":"stdio","command":"node"}},"sensitive":false},
       {"name":"linear-server","harnesses":{"claude":{"present":true,"enabled":true,"scope":"user","transport":"http"},"codex":{"present":true,"enabled":true,"scope":"user","transport":"http"}},"sensitive":false},
       {"name":"figma","harnesses":{"claude":{"present":true,"enabled":true,"scope":"user","transport":"http"}},"sensitive":false},
       {"name":"railway","harnesses":{"claude":{"present":true,"enabled":true,"scope":"user","transport":"stdio","command":"npx"}},"sensitive":true,"sensitiveReasons":["holds-secrets"]},
       {"name":"posthog","harnesses":{"claude":{"present":true,"enabled":true,"scope":"plugin","transport":"http"}},"sensitive":false},
       {"name":"gmail","harnesses":{"claude":{"present":true,"enabled":true,"scope":"composio","transport":"http"}},"sensitive":true,"sensitiveReasons":["private-data","external-write"]},
       {"name":"granola","harnesses":{"claude":{"present":true,"enabled":true,"scope":"user","transport":"http"}},"sensitive":true,"sensitiveReasons":["private-data"]}
      ],
      "skills":[
       {"name":"fleet-task","harnesses":{"claude":"user","devin":"user"}},
       {"name":"code-review","harnesses":{"claude":"user"}},
       {"name":"shephrd:shephrd-project","harnesses":{"claude":"plugin"}},
       {"name":"swiftui-pro","harnesses":{"claude":"user","codex":"user"}},
       {"name":"cold-email","harnesses":{"claude":"user"}}
      ]}}
    """)

    /// The busy agent's Workspace: its policy hides one vercel skill; no inventory (no Sensitive tags).
    static let busyWorkspace: WorkspaceCapabilities = decode("""
    {"workspaceId":"wA","policy":{"mcp":{"deny":[],"optIn":[]},"skills":{"deny":["vercel:deploy"]}},
     "inventory":{"builtAt":\(now),"errors":[],"mcps":[],"skills":[]}}
    """)

    private static func decode<T: Decodable>(_ json: String) -> T {
        // A fixture that doesn't decode is a bug in this file: fail loudly in DEBUG.
        try! JSONDecoder().decode(T.self, from: Data(json.utf8))
    }
}
#endif
