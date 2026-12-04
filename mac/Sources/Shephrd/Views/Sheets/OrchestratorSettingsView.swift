import SwiftUI

/// Settings → Orchestrator: which Anthropic-compatible endpoint and model the Workspace agents run on
/// (`GET`/`PUT /api/orchestrator/model`, docs/API.md "Orchestrator model"). The harness stays Claude Code — hooks,
/// Needs-you cards and the plugin's SessionStart role keep working — while the model behind it can be a cheaper one
/// (z.ai GLM, Baseten, DeepSeek, MiniMax, or a custom endpoint). Anthropic (default) clears the endpoint back to the
/// local Claude login. Saving restarts every running Workspace agent; each resumes its session on the new endpoint.
/// The token goes to the server once and is never shown again (`tokenSource` says where it lives).
struct OrchestratorSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var status: OrchestratorModelStatus?
    @State private var provider = Provider.anthropic
    @State private var baseUrl = ""
    @State private var model = ""
    @State private var token = ""
    /// Set when the token field was touched this load: distinguishes "keep" from "unchanged because empty".
    @State private var tokenEdited = false
    @State private var harnessStatus: OrchestratorHarnessStatus?
    @State private var driver = DriverChoice.sdk
    @State private var harnessModel = ""
    @State private var error: String?
    @State private var busy = false
    private var api: APIClient { store.api }
    /// Off-screen renders pass the status in (`--render-orchestrator-settings`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: OrchestratorModelStatus? = nil) {
        _status = State(initialValue: initial)
        snapshot = initial != nil
        if let s = initial {
            _provider = State(initialValue: Provider.of(s.baseUrl))
            _baseUrl = State(initialValue: s.baseUrl ?? "")
            _model = State(initialValue: s.model ?? "")
        }
    }

    enum Provider: String, CaseIterable, Identifiable {
        case anthropic, zai, baseten, deepseek, minimax, custom
        var id: String { rawValue }

        var label: String {
            switch self {
            case .anthropic: return "Anthropic"
            case .zai: return "z.ai"
            case .baseten: return "Baseten"
            case .deepseek: return "DeepSeek"
            case .minimax: return "MiniMax"
            case .custom: return "Custom"
            }
        }

        /// The Anthropic Messages-compatible endpoint; nil for Anthropic itself.
        var baseUrl: String? {
            switch self {
            case .anthropic: return nil
            case .zai: return "https://api.z.ai/api/anthropic"
            case .baseten: return "https://inference.baseten.co"
            case .deepseek: return "https://api.deepseek.com/anthropic"
            case .minimax: return "https://api.minimaxi.com/anthropic"
            case .custom: return nil
            }
        }

        /// A model the endpoint is known to serve, as a starting point.
        var modelPlaceholder: String {
            switch self {
            case .anthropic: return "Claude default"
            case .zai: return "GLM-5.3"
            case .baseten: return "zai-org/GLM-5.3"
            case .deepseek: return "deepseek-chat"
            case .minimax: return "MiniMax-M3"
            case .custom: return "model id"
            }
        }

        static func of(_ baseUrl: String?) -> Provider {
            allCases.first { $0 != .custom && $0.baseUrl == baseUrl } ?? .custom
        }
    }

    /// The harnesses the server supports, each on its one driver (`GET`/`PUT /api/orchestrator/harness`,
    /// docs/plans/orchestrator-harness.md): Claude on the embedded Agent SDK at full fidelity, or acpx
    /// driving the Codex or Devin CLI. Claude never runs through acpx.
    enum DriverChoice: String, CaseIterable, Identifiable {
        case sdk, acpxCodex, acpxDevin, eve
        var id: String { rawValue }

        var label: String {
            switch self {
            case .sdk: return "Claude Code (Agent SDK)"
            case .acpxCodex: return "Codex via acpx"
            case .acpxDevin: return "Devin via acpx"
            case .eve: return "eve (OpenAI-compatible)"
            }
        }

        var note: String {
            switch self {
            case .sdk: return "Full fidelity: your skills, hooks and the Needs-you approval cards."
            case .acpxCodex: return "OpenAI on your ChatGPT subscription login. Inherited API keys are excluded."
            case .acpxDevin: return "Devin on your local Devin login, driven through acpx."
            case .eve: return "Vercel eve on any OpenAI-compatible model: SubQ (subq-savant-1.4) unless the model is set. Key from SUBQ_API_KEY in the env file."
            }
        }

        static func of(_ s: OrchestratorHarnessStatus) -> DriverChoice {
            if s.driver == .sdk { return .sdk }
            if s.driver == .eve { return .eve }
            switch s.harness {
            case .codex: return .acpxCodex
            case .devin: return .acpxDevin
            case .eve: return .eve
            case .claude: return .sdk // an older server's acpx + claude
            }
        }

        var values: (OrchestratorHarnessStatus.Driver, OrchestratorHarnessStatus.Harness) {
            switch self {
            case .sdk: return (.sdk, .claude)
            case .acpxCodex: return (.acpx, .codex)
            case .acpxDevin: return (.acpx, .devin)
            case .eve: return (.eve, .eve)
            }
        }
    }

    var body: some View {
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: 520)
        .frame(minHeight: 200)
        .task(id: store.serverId) {
            guard !snapshot else { return }
            status = nil
            await load()
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            if driver == .sdk { section("Claude endpoint") {
                Picker("Provider", selection: $provider) {
                    ForEach(Provider.allCases) { p in Text(p.label).tag(p) }
                }
                .onChange(of: provider) { _, p in
                    if let url = p.baseUrl { baseUrl = url }
                    if p != .custom { model = "" }
                }
                if provider != .anthropic {
                    HStack { Text("Endpoint"); Spacer(); TextField("https://…", text: $baseUrl).textFieldStyle(.roundedBorder).frame(width: 320) }
                        .disabled(status?.envOverrides?.baseUrl == true)
                    HStack { Text("Model"); Spacer(); TextField(provider.modelPlaceholder, text: $model).textFieldStyle(.roundedBorder).frame(width: 320) }
                        .disabled(status?.envOverrides?.model == true)
                    HStack { Text("Token"); Spacer(); SecureField(tokenHint, text: $token).textFieldStyle(.roundedBorder).frame(width: 320) }
                        .disabled(status?.envOverrides?.token == true)
                        .onChange(of: token) { _, _ in tokenEdited = true }
                    Text("Sent to the agent as ANTHROPIC_BASE_URL, ANTHROPIC_MODEL and ANTHROPIC_AUTH_TOKEN.")
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    Text("The Workspace agents run on Anthropic with your local Claude login.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            } }

            section("Harness") {
                Picker("Driver", selection: Binding(get: { driver }, set: { choice in
                    driver = choice
                    harnessModel = ""
                })) {
                    ForEach(DriverChoice.allCases) { d in Text(d.label).tag(d) }
                }
                if driver != .sdk {
                    HStack { Text("Model"); Spacer(); TextField("harness default", text: $harnessModel).textFieldStyle(.roundedBorder).frame(width: 320) }
                }
                Text(driver.note).font(.caption).foregroundStyle(.secondary)
                if driver != .sdk {
                    Text("Switching carries recent conversation, plans and memory into a new harness session. Original transcripts remain saved.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }

            if let s = status, s.envOverrides.map({ $0.baseUrl || $0.model || $0.token }) == true {
                Label("Some fields are set by SHEPHRD_ORCHESTRATOR_* on the server and can't change here.", systemImage: "lock")
                    .font(.caption).foregroundStyle(.orange)
            }

            HStack {
                if let error { Text(error).foregroundStyle(.red).font(.caption) }
                Spacer()
                if provider != .anthropic, status?.tokenSource != nil, status?.envOverrides?.token != true {
                    Button("Clear token") { Task { await save(clearToken: true) } }.disabled(busy)
                }
                Button("Save") { Task { await save() } }.disabled(busy || !dirty)
            }
            Text("Saving applies to Workspace chats at the end of the current turn, without restarting Shephrd. General → Primary agent also migrates open local sessions when idle.")
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(20)
    }

    private func section(_ title: String?, @ViewBuilder body: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title { Text(title).font(.headline) }
            body()
        }
    }

    private var tokenHint: String {
        status?.tokenSource != nil ? "saved — leave blank to keep" : "endpoint token"
    }

    /// Anything on screen that differs from the status the server reported.
    private var dirty: Bool {
        let s = status
        let wantUrl = provider == .anthropic ? "" : baseUrl.trimmingCharacters(in: .whitespaces)
        let wantModel = model.trimmingCharacters(in: .whitespaces)
        let endpointDirty = (s?.baseUrl ?? "") != wantUrl || (s?.model ?? "") != wantModel || tokenEdited
        return endpointDirty || harnessDirty
    }

    /// The harness choice or its model override differs from what the server reported.
    private var harnessDirty: Bool {
        guard let h = harnessStatus else { return false }
        let (d, hh) = driver.values
        return d != h.driver || hh != h.harness || harnessModel.trimmingCharacters(in: .whitespaces) != (h.model ?? "")
    }

    private func load() async {
        error = nil
        do {
            let s = try await api.orchestratorModel()
            status = s
            provider = Provider.of(s.baseUrl)
            baseUrl = s.baseUrl ?? ""
            model = s.model ?? ""
            token = ""
            tokenEdited = false
            let h = try await api.orchestratorHarness()
            harnessStatus = h
            driver = DriverChoice.of(h)
            harnessModel = h.model ?? ""
        } catch {
            self.error = AddWorkspaceSheet.message(error)
        }
    }

    private func save(clearToken: Bool = false) async {
        busy = true
        defer { busy = false }
        error = nil
        var u = OrchestratorModelUpdate()
        let s = status
        let wantUrl = provider == .anthropic ? "" : baseUrl.trimmingCharacters(in: .whitespaces)
        let wantModel = model.trimmingCharacters(in: .whitespaces)
        if (s?.baseUrl ?? "") != wantUrl { u.baseUrl = wantUrl.isEmpty ? .clear : .set(wantUrl) }
        if (s?.model ?? "") != wantModel { u.model = wantModel.isEmpty ? .clear : .set(wantModel) }
        if clearToken { u.token = .clear } else if tokenEdited && !token.isEmpty { u.token = .set(token) }
        do {
            let next = try await api.setOrchestratorModel(u)
            status = next
            provider = Provider.of(next.baseUrl)
            baseUrl = next.baseUrl ?? ""
            model = next.model ?? ""
            token = ""
            tokenEdited = false
            if harnessDirty {
                var hu = OrchestratorHarnessUpdate()
                let (d, hh) = driver.values
                if let h = harnessStatus {
                    if d != h.driver { hu.driver = .set(d) }
                    if hh != h.harness { hu.harness = .set(hh) }
                    let wantHarnessModel = harnessModel.trimmingCharacters(in: .whitespaces)
                    if wantHarnessModel != (h.model ?? "") { hu.model = wantHarnessModel.isEmpty ? .clear : .set(wantHarnessModel) }
                }
                let nextHarness = try await api.setOrchestratorHarness(hu)
                harnessStatus = nextHarness
                driver = DriverChoice.of(nextHarness)
                harnessModel = nextHarness.model ?? ""
            }
        } catch {
            self.error = AddWorkspaceSheet.message(error)
        }
    }
}
