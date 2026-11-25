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
        case .needsAuth: return Theme.needs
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
    var phoneHasProblem: Bool { mcps.contains { $0.status.phoneIsProblem } || !pluginErrors.isEmpty }
}

// MARK: - Chip

/// The chip on an agent's chat (`ChatView`, above the transcript): "5 MCPs · 40 skills", amber when a server failed or
/// needs sign-in. Tap → `AgentToolsSheet`. Hidden until the server has answered (an older server: never).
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
                            .font(.system(size: 11, weight: .semibold))
                        Text("\(caps.phoneActiveMcps.count) MCP\(caps.phoneActiveMcps.count == 1 ? "" : "s") · \(caps.phoneEnabledSkills.count) skill\(caps.phoneEnabledSkills.count == 1 ? "" : "s")")
                            .font(.caption.weight(.semibold)).lineLimit(1)
                    }
                    .foregroundStyle(caps.phoneHasProblem ? Theme.needs : Theme.text2)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 26)
                    .background(Theme.surface2, in: Capsule())
                    .overlay(Capsule().strokeBorder(caps.phoneHasProblem ? Theme.needs.opacity(0.5) : Theme.line, lineWidth: Theme.hairline))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Agent tools: \(caps.phoneActiveMcps.count) MCP servers, \(caps.phoneEnabledSkills.count) skills\(caps.phoneHasProblem ? ", something needs attention" : "")")
                .accessibilityHint("Shows this agent's MCP servers and skills")
            }
        }
        .task(id: paneId) { await store.loadAgentCapabilities(paneId) }
        .sheet(isPresented: $showing) {
            NavigationStack { AgentToolsSheet(paneId: paneId, workspaceId: workspaceId, agentName: agentName) }
                .presentationDetents([.medium, .large])
        }
    }
}

// MARK: - One agent's list

/// What one agent has, read-only, live from SSE `capabilities` (through `MobileStore.capabilities`): its MCP servers
/// with status and a Sensitive tag, its skills (hidden ones marked), plugin errors, and a link to the Workspace's policy.
struct AgentToolsSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let paneId: String
    let workspaceId: String
    let agentName: String
    /// DEBUG `-agentToolsFixture`: shown instead of the store's entry and the server's inventory (no server read).
    var fixture: AgentCapabilities? = nil
    var fixtureWorkspace: WorkspaceCapabilities? = nil
    /// The Workspace's inventory, for the Sensitive tag and its reasons (an agent's own list only marks sensitive
    /// servers that are off).
    @State private var workspace: WorkspaceCapabilities?
    @State private var showHiddenSkills = false

    private func sensitiveReasons(_ name: String) -> [SensitiveReason]? {
        guard let e = workspace?.inventory.mcps.first(where: { $0.name == name }), e.sensitive else { return nil }
        return e.sensitiveReasons
    }

    var body: some View {
        let caps = fixture ?? store.capabilities[paneId]
        List {
            if let caps {
                Section {
                    LabeledContent("Harness", value: caps.harness.phoneLabel)
                    LabeledContent("From", value: caps.source == .live ? "What the agent reported" : "Its launch settings")
                    LabeledContent("Updated", value: Date(timeIntervalSince1970: caps.observedAt / 1000).formatted(.relative(presentation: .named)))
                }
                .listRowBackground(Theme.surface1)

                if !caps.pluginErrors.isEmpty {
                    Section("Plugin errors") {
                        ForEach(Array(caps.pluginErrors.enumerated()), id: \.offset) { _, e in
                            Label(e, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Palette.warning)
                        }
                    }
                    .listRowBackground(Theme.surface1)
                }

                Section {
                    if caps.mcps.isEmpty { Text("No MCP servers.").font(.footnote).foregroundStyle(Theme.text2) }
                    ForEach(caps.mcps.sorted { ($0.status == .denied ? 1 : 0, $0.name) < ($1.status == .denied ? 1 : 0, $1.name) }) { m in
                        mcpRow(m)
                    }
                } header: {
                    Text("MCP servers")
                }
                .listRowBackground(Theme.surface1)

                Section {
                    let enabled = caps.skills.filter(\.enabled).sorted { $0.name < $1.name }
                    let hidden = caps.skills.filter { !$0.enabled }.sorted { $0.name < $1.name }
                    if caps.skills.isEmpty { Text("No skills.").font(.footnote).foregroundStyle(Theme.text2) }
                    ForEach(enabled) { s in skillRow(s) }
                    if !hidden.isEmpty {
                        DisclosureGroup("Hidden by this Workspace (\(hidden.count))", isExpanded: $showHiddenSkills) {
                            ForEach(hidden) { s in skillRow(s) }
                        }
                        .font(.footnote).foregroundStyle(Theme.text2)
                    }
                } header: {
                    Text("Skills")
                }
                .listRowBackground(Theme.surface1)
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
                Text("What this Workspace's agents may use. Changing it needs a full-access device.")
            }
            .listRowBackground(Theme.surface1)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.sheet)
        .navigationTitle(agentName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        .refreshable { if fixture == nil { await store.loadAgentCapabilities(paneId) }; await loadWorkspace() }
        .task { await loadWorkspace() }
    }

    private func mcpRow(_ m: AgentMcp) -> some View {
        let reasons = sensitiveReasons(m.name)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(m.name).foregroundStyle(m.status == .denied ? Theme.text3 : Theme.text).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if reasons != nil || m.sensitive == true { Pill(text: "Sensitive", color: Theme.needs, systemImage: "lock") }
                Pill(text: m.status.phonePhrase, color: m.status.phoneColor)
            }
            HStack(spacing: 6) {
                Text(m.scope.phoneLabel)
                if m.status == .denied {
                    Text(m.sensitive == true ? "· off until the Workspace allows it for Sessions" : "· denied by this Workspace")
                } else if let reasons, !reasons.isEmpty {
                    Text("· " + reasons.map(\.phoneLabel).joined(separator: ", "))
                }
            }
            .font(.caption).foregroundStyle(Theme.text3).lineLimit(2)
        }
        .accessibilityElement(children: .combine)
    }

    private func skillRow(_ s: AgentSkill) -> some View {
        HStack {
            Text(s.name).foregroundStyle(s.enabled ? Theme.text : Theme.text3).lineLimit(1).truncationMode(.middle)
            Spacer()
            Text(s.enabled ? s.scope.phoneLabel : "Hidden").font(.caption).foregroundStyle(Theme.text3)
        }
        .accessibilityElement(children: .combine)
    }

    private func loadWorkspace() async {
        if let fixtureWorkspace { workspace = fixtureWorkspace; return }
        guard let client = store.client else { return }
        if let w = try? await client.workspaceCapabilities(workspaceId), store.isCurrent(client) { workspace = w }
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
            if loaded != nil, let scope, scope != LanScope.full {
                Label(Self.readOnlyReason, systemImage: "lock")
                    .font(.footnote).foregroundStyle(Theme.text2)
                    .listRowBackground(Theme.surface1)
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Palette.warning)
                    .listRowBackground(Theme.surface1)
            }
            if let w = loaded {
                if !w.inventory.errors.isEmpty {
                    Section("Couldn't read") {
                        ForEach(Array(w.inventory.errors.enumerated()), id: \.offset) { _, e in
                            Text(e).font(.caption).foregroundStyle(Theme.text2)
                        }
                    }
                    .listRowBackground(Theme.surface1)
                }
                Section {
                    if w.inventory.mcps.isEmpty { Text("No MCP servers configured.").font(.footnote).foregroundStyle(Theme.text2) }
                    ForEach(w.inventory.mcps.sorted { $0.name < $1.name }) { m in mcpRow(m) }
                } header: {
                    Text("MCP servers")
                } footer: {
                    Text("Deny hides a server from every agent in this Workspace. Sensitive servers are off for Sessions until allowed.")
                }
                .listRowBackground(Theme.surface1)

                Section {
                    let q = skillSearch.trimmingCharacters(in: .whitespaces).lowercased()
                    let skills = w.inventory.skills.filter { q.isEmpty || $0.name.lowercased().contains(q) }.sorted { $0.name < $1.name }
                    TextField("Filter skills", text: $skillSearch).textInputAutocapitalization(.never).autocorrectionDisabled()
                    if skills.isEmpty { Text("No skills.").font(.footnote).foregroundStyle(Theme.text2) }
                    ForEach(skills) { s in
                        Toggle(isOn: binding(\.skills.deny, s.name)) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(s.name).lineLimit(1).truncationMode(.middle)
                                Text(s.harnesses.present.map(\.harness.phoneLabel).joined(separator: ", ")).font(.caption).foregroundStyle(Theme.text3)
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
                .listRowBackground(Theme.surface1)
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.sheet)
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Agent tools")
        .navigationBarTitleDisplayMode(.inline)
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
                Text(m.name).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if m.sensitive { Pill(text: "Sensitive", color: Theme.needs, systemImage: "lock") }
            }
            Text((m.harnesses.present.map(\.harness.phoneLabel) + m.sensitiveReasons.map(\.phoneLabel)).joined(separator: " · "))
                .font(.caption).foregroundStyle(Theme.text3).lineLimit(2)
            Toggle("Deny", isOn: binding(\.mcp.deny, m.name))
                .disabled(!editable)
                .accessibilityLabel("Deny \(m.name)")
            if m.sensitive {
                Toggle("Allow for Sessions", isOn: binding(\.mcp.optIn, m.name))
                    .disabled(!editable || draft.mcp.deny.contains(m.name))
                    .accessibilityLabel("Allow \(m.name) for Sessions")
            }
        }
        .font(.subheadline)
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

/// `-agentToolsFixture [list|policy]`: the Agent tools list (default) or the Workspace toggles on made-up data, in
/// `phone` scope (so the switches are read-only, as on a real phone), with no server. For simulator screenshots.
/// The list is a sheet over a stand-in chat page with the chip; `policy` pushes straight to the toggles.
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
                            .font(.caption.weight(.semibold)).foregroundStyle(Theme.needs)
                            .padding(.horizontal, 10).frame(minHeight: 26)
                            .background(Theme.surface2, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.bg.ignoresSafeArea())
                .navigationTitle("capacitr-app")
                .navigationBarTitleDisplayMode(.inline)
            }
            .sheet(isPresented: $showing) {
                NavigationStack {
                    AgentToolsSheet(paneId: "workspace-agent:wA", workspaceId: "wA", agentName: "Workspace agent",
                                    fixture: AgentToolsFixtures.agent, fixtureWorkspace: AgentToolsFixtures.workspace)
                }
                .presentationDetents([.medium, .large])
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

    private static func decode<T: Decodable>(_ json: String) -> T {
        // A fixture that doesn't decode is a bug in this file: fail loudly in DEBUG.
        try! JSONDecoder().decode(T.self, from: Data(json.utf8))
    }
}
#endif
