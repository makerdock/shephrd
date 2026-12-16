import SwiftUI

/// Settings → General → Agents, the model block: which model the Workspace agents run, and (on Claude Code) which
/// Anthropic-compatible endpoint serves it. It replaces the old Orchestrator page; every value goes where it always
/// went — the model to `PUT /api/orchestrator/harness` (`orchestrator-harness.json`), the endpoint, model and token to
/// `PUT /api/orchestrator/model` (`orchestrator-model.json`) — so nothing saved before moves or resets.
///
/// Which harness runs the Workspace agents is not chosen here: it is the Primary agent and "Workspace chats run on"
/// rows above (instant save). This block edits what those run *on*, and unlike them it saves explicitly, because a save
/// restarts every running Workspace agent and the fields take free text and a token.
///
/// The model menu is the harness's own list (`GET /api/orchestrator/models`); with no list (no agent running, a harness
/// that can't say, eve) it is a text field. While the model is unset the row says which model runs, never an empty field.
struct WorkspaceAgentModelSection: View {
    @Environment(AppStore.self) private var store
    var harness: OrchestratorHarnessStore
    @State private var endpoint: OrchestratorModelStatus?
    @State private var provider = Provider.anthropic
    @State private var baseUrl = ""
    @State private var model = ""
    @State private var token = ""
    /// Set when the token field was touched this load: distinguishes "keep" from "unchanged because empty".
    @State private var tokenEdited = false
    @State private var harnessModel = ""
    @State private var models: [OrchestratorModelOption] = []
    /// "Other…" picked: the menu gives way to a text field for an id the harness doesn't list.
    @State private var typing = false
    @State private var error: String?
    @State private var busy = false
    private var api: APIClient { store.api }
    /// Off-screen renders pass the endpoint in (`--render-settings`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(harness: OrchestratorHarnessStore, previewEndpoint: OrchestratorModelStatus? = nil, previewModels: [OrchestratorModelOption] = []) {
        self.harness = harness
        _endpoint = State(initialValue: previewEndpoint)
        _models = State(initialValue: previewModels)
        _harnessModel = State(initialValue: harness.status?.model ?? "")
        snapshot = previewEndpoint != nil
        if let s = previewEndpoint {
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

    var body: some View {
        Group {
            if let h = harness.status {
                content(h)
            }
        }
        .environment(\.renderingSnapshot, snapshot)
        .motion(value: provider)
        .motion(Motion.quick, value: dirty)
        .motion(Motion.quick, value: busy)
        .motion(value: error)
        .motion(value: typing)
        .task(id: store.serverId) {
            guard !snapshot else { return }
            await loadEndpoint()
        }
        // The harness changed under us (Primary agent moved, a save elsewhere): its model list and model are another's.
        .task(id: harness.status.map { "\($0.driver.rawValue):\($0.harness.rawValue)" } ?? "") {
            guard !snapshot, harness.status != nil else { return }
            models = (try? await api.orchestratorModels())?.models ?? []
        }
        .onChange(of: harness.status) { _, next in
            guard !snapshot else { return }
            harnessModel = next?.model ?? ""
            typing = false
        }
    }

    // MARK: Content

    @ViewBuilder private func content(_ h: OrchestratorHarnessStatus) -> some View {
        let sdk = h.driver == .sdk
        // On Claude Code a model set on the endpoint beats the one below, so showing both would lie.
        let endpointDecides = sdk && provider != .anthropic
        SettingsSection(title: "Workspace agent model", footer: footer(h)) {
            SettingsRow(icon: "cpu", title: "Runs on", subtitle: "Set by Primary agent and Workspace chats above") {
                Text(h.harnessName).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
            }
            if !endpointDecides {
                SettingsRow(icon: "textformat", title: "Model", subtitle: "Running: \(h.runningModel())") {
                    modelControl(h)
                }
                .motionTransition(Motion.item)
            }
        }

        if sdk {
            SettingsSection(title: "Claude endpoint", footer: provider == .anthropic
                ? "The Workspace agents run on Anthropic with your local Claude login."
                : "Sent to the agent as ANTHROPIC_BASE_URL, ANTHROPIC_MODEL and ANTHROPIC_AUTH_TOKEN. Its model is the one the agent runs.") {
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
                            TextField("https://…", text: $baseUrl).frame(width: 260)
                                .disabled(endpoint?.envOverrides?.baseUrl == true)
                        }
                        SettingsRow(icon: "textformat", title: "Model") {
                            TextField(provider.modelPlaceholder, text: $model).frame(width: 260)
                                .disabled(endpoint?.envOverrides?.model == true)
                        }
                        SettingsRow(icon: "key", title: "Token") {
                            SecureField(tokenHint, text: $token).frame(width: 260)
                                .disabled(endpoint?.envOverrides?.token == true)
                                .onChange(of: token) { _, _ in tokenEdited = true }
                        }
                    }
                    .motionTransition(Motion.item)
                }
            }
            .motionTransition(Motion.item)
        }

        if let s = endpoint, s.envOverrides.map({ $0.baseUrl || $0.model || $0.token }) == true {
            SettingsNotice(text: "Some fields are set by SHEPHRD_ORCHESTRATOR_* on the server and can't change here.", isError: false)
        }
        if let error { SettingsNotice(text: error) }

        // The save bar is always here, so the page is the same height before and after an edit.
        HStack(spacing: 6) {
            Text("Saving restarts the Workspace agents; each resumes at the end of its current turn.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 16)
            if sdk, provider != .anthropic, endpoint?.tokenSource != nil, endpoint?.envOverrides?.token != true {
                Button("Clear token…") { Task { await save(clearToken: true) } }.buttonStyle(.settingsGhost).disabled(busy)
            }
            Button(busy ? "Saving…" : "Save") { Task { await save() } }.buttonStyle(.settingsPrimary).disabled(busy || !dirty)
        }
    }

    private func footer(_ h: OrchestratorHarnessStatus) -> String {
        switch h.driver {
        case .sdk: return "Claude Code on the embedded Agent SDK: your skills, hooks and the Needs-you approval cards. Unset, Claude Code picks its own default."
        case .acpx: return "\(h.harnessName) driven through acpx on your local login. Unset, \(h.harnessName) picks its own default. Changing the harness starts a fresh session with a handoff."
        case .eve: return "Vercel eve on any OpenAI-compatible model. Key from SUBQ_API_KEY in the env file."
        }
    }

    /// The model: the harness's own menu when it listed models, a text field otherwise (or after "Other…").
    @ViewBuilder private func modelControl(_ h: OrchestratorHarnessStatus) -> some View {
        if models.isEmpty || typing {
            HStack(spacing: 8) {
                TextField(h.runningModel(endpointModel: nil), text: $harnessModel).frame(width: 220)
                if typing {
                    Button("List") { typing = false }.buttonStyle(.settingsGhost)
                }
            }
        } else {
            SettingsMenuPicker("Model", selection: Binding(get: { harnessModel }, set: { choice in
                if choice == Self.otherId { typing = true } else { harnessModel = choice }
            }), options: Self.menuOptions(models: models, current: harnessModel, defaultTitle: h.defaultModel.map { "Default (\($0))" } ?? "Default"))
        }
    }

    static let otherId = "\u{0}other"

    /// The menu rows: "Default" (the model unset), the harness's models, the current value when the harness doesn't list
    /// it (a model typed earlier is never dropped from view), then "Other…".
    static func menuOptions(models: [OrchestratorModelOption], current: String, defaultTitle: String) -> [(value: String, title: String)] {
        var out: [(value: String, title: String)] = [("", defaultTitle)]
        out += models.filter { $0.id != "default" }.map { ($0.id, $0.title) }
        if !current.isEmpty, !models.contains(where: { $0.id == current }) { out.append((current, current)) }
        out.append((otherId, "Other…"))
        return out
    }

    private var tokenHint: String {
        endpoint?.tokenSource != nil ? "saved — leave blank to keep" : "endpoint token"
    }

    // MARK: Dirty and save

    /// Anything on screen that differs from what the server reported.
    private var dirty: Bool { endpointDirty || harnessDirty }

    private var endpointDirty: Bool {
        guard let s = endpoint else { return false }
        let wantUrl = provider == .anthropic ? "" : baseUrl.trimmingCharacters(in: .whitespaces)
        let wantModel = model.trimmingCharacters(in: .whitespaces)
        return (s.baseUrl ?? "") != wantUrl || (s.model ?? "") != wantModel || tokenEdited
    }

    private var harnessDirty: Bool {
        guard let h = harness.status else { return false }
        return harnessModel.trimmingCharacters(in: .whitespaces) != (h.model ?? "")
    }

    private func loadEndpoint() async {
        error = nil
        do {
            let s = try await api.orchestratorModel()
            endpoint = s
            provider = Provider.of(s.baseUrl)
            baseUrl = s.baseUrl ?? ""
            model = s.model ?? ""
            token = ""
            tokenEdited = false
        } catch {
            self.error = AddWorkspaceSheet.message(error)
        }
        await harness.refresh { try await api.orchestratorHarness() }
        harnessModel = harness.status?.model ?? ""
    }

    private func save(clearToken: Bool = false) async {
        busy = true
        defer { busy = false }
        error = nil
        do {
            if endpointDirty || clearToken {
                var u = OrchestratorModelUpdate()
                let s = endpoint
                let wantUrl = provider == .anthropic ? "" : baseUrl.trimmingCharacters(in: .whitespaces)
                let wantModel = model.trimmingCharacters(in: .whitespaces)
                if (s?.baseUrl ?? "") != wantUrl { u.baseUrl = wantUrl.isEmpty ? .clear : .set(wantUrl) }
                if (s?.model ?? "") != wantModel { u.model = wantModel.isEmpty ? .clear : .set(wantModel) }
                if clearToken { u.token = .clear } else if tokenEdited && !token.isEmpty { u.token = .set(token) }
                let next = try await api.setOrchestratorModel(u)
                endpoint = next
                provider = Provider.of(next.baseUrl)
                baseUrl = next.baseUrl ?? ""
                model = next.model ?? ""
                token = ""
                tokenEdited = false
            }
            if harnessDirty {
                let want = harnessModel.trimmingCharacters(in: .whitespaces)
                let next = try await api.setOrchestratorHarness(OrchestratorHarnessUpdate(model: want.isEmpty ? .clear : .set(want)))
                harness.apply(next)
                harnessModel = next.model ?? ""
            }
            // Whatever the saves answered, read the stored setting once more: what the page shows is what the server holds.
            await harness.refresh { try await api.orchestratorHarness() }
        } catch {
            self.error = AddWorkspaceSheet.message(error)
        }
    }
}
