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
        SettingsPage(status: statusLine, lead: "Which model the Workspace agents run on, and the harness that drives it.") { content }
        .environment(\.renderingSnapshot, snapshot)
        // Skeleton → the form, a driver or provider revealing its fields, Save turning live, an error.
        .motion(value: status == nil && harnessStatus == nil && error == nil)
        .motion(value: driver)
        .motion(value: provider)
        .motion(Motion.quick, value: dirty)
        .motion(Motion.quick, value: busy)
        .motion(value: error)
        .task(id: store.serverId) {
            guard !snapshot else { return }
            status = nil
            await load()
        }
    }

    /// "Claude Code (Agent SDK) on Anthropic." and whether an edit is waiting to be saved.
    private var statusLine: Text {
        if status == nil && harnessStatus == nil && error == nil && !snapshot { return SettingsStatusText.make("", "Reading the orchestrator's settings…") }
        let on = driver == .sdk ? " on \(provider.label)" : ""
        return SettingsStatusText.make("\(driver.label)\(on).", busy ? "Saving…" : dirty ? "Not saved yet." : "")
    }

    @ViewBuilder private var content: some View {
        let loading = status == nil && harnessStatus == nil && error == nil && !snapshot
        if loading {
            SettingsSection(title: "Harness") { SettingsSkeleton(rows: 2) }
        } else {
            SettingsSection(title: "Harness", footer: driver.note + (driver != .sdk ? " Switching carries recent conversation, plans and memory into a new harness session. Original transcripts remain saved." : "")) {
                SettingsRow(icon: "cpu", title: "Driver") {
                    SettingsMenuPicker("Driver", selection: Binding(get: { driver }, set: { choice in
                        driver = choice
                        harnessModel = ""
                    }), options: DriverChoice.allCases.map { ($0, $0.label) })
                }
                if driver != .sdk {
                    SettingsRow(icon: "textformat", title: "Model") {
                        TextField("harness default", text: $harnessModel).frame(width: 300)
                    }
                    .motionTransition(Motion.item)
                }
            }

            if driver == .sdk {
                Group {
                SettingsSection(title: "Claude endpoint", footer: provider == .anthropic
                    ? "The Workspace agents run on Anthropic with your local Claude login."
                    : "Sent to the agent as ANTHROPIC_BASE_URL, ANTHROPIC_MODEL and ANTHROPIC_AUTH_TOKEN.") {
                    SettingsRow(icon: "network", title: "Provider") {
                        SettingsMenuPicker("Provider", selection: $provider, options: Provider.allCases.map { ($0, $0.label) })
                        .onChange(of: provider) { _, p in
                            if let url = p.baseUrl { baseUrl = url }
                            if p != .custom { model = "" }
                        }
                    }
                    if provider != .anthropic {
                        Group {
                        SettingsRow(icon: "link", title: "Endpoint") {
                            TextField("https://…", text: $baseUrl).frame(width: 300)
                                .disabled(status?.envOverrides?.baseUrl == true)
                        }
                        SettingsRow(icon: "textformat", title: "Model") {
                            TextField(provider.modelPlaceholder, text: $model).frame(width: 300)
                                .disabled(status?.envOverrides?.model == true)
                        }
                        SettingsRow(icon: "key", title: "Token") {
                            SecureField(tokenHint, text: $token).frame(width: 300)
                                .disabled(status?.envOverrides?.token == true)
                                .onChange(of: token) { _, _ in tokenEdited = true }
                        }
                        }
                        .motionTransition(Motion.item)
                    }
                }
                }
                .motionTransition(Motion.item)
            }

            if let s = status, s.envOverrides.map({ $0.baseUrl || $0.model || $0.token }) == true {
                SettingsNotice(text: "Some fields are set by SHEPHRD_ORCHESTRATOR_* on the server and can't change here.", isError: false)
            }
            if let error { SettingsNotice(text: error) }

            // The save bar is always here, so the page is the same height before and after an edit.
            HStack(spacing: 6) {
                Text("Applies to Workspace chats at the end of the current turn, without restarting Shephrd. General → Primary agent also migrates open local sessions when idle.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 16)
                if driver == .sdk, provider != .anthropic, status?.tokenSource != nil, status?.envOverrides?.token != true {
                    Button("Clear token…") { Task { await save(clearToken: true) } }.buttonStyle(.settingsGhost).disabled(busy)
                }
                Button(busy ? "Saving…" : "Save") { Task { await save() } }.buttonStyle(.settingsPrimary).disabled(busy || !dirty).keyboardShortcut(.defaultAction)
            }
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
