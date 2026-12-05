import SwiftUI

/// Settings on the phone (⋯ → Settings): the parts of the Mac's Settings that choose what agents run on and where.
/// One route pair, `GET`/`PUT /api/settings/phone` (docs/API.md "Phone settings"), both allowlisted:
///
/// - **Agents**: the primary harness for new agents and new Workers (the Mac's Settings → General).
/// - **Workspace agent**: its harness (Claude Code, Codex, Devin, eve) and model (Settings → Orchestrator). On Claude the
///   model is the endpoint's; the endpoint itself (host shown, never editable here) and its token stay on the Mac.
/// - **Sandbox**: Instabox's "Run every Session in Instabox", boxes at once and the daily spend cap (Settings → Instabox).
///   Signing in and the GitHub / Claude tokens stay on the Mac; the phone sees only "Connected / Not connected".
///
/// Every change is sent at once, optimistic, and the server's answer replaces the page; a refusal (an unknown model id,
/// a cap out of range, Instabox not ready) puts the stored settings back and shows the server's words.
struct PhoneSettingsView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var settings: PhoneSettings?
    @State private var loadError: String?
    @State private var error: String?
    @State private var busy = false
    /// The model fields' drafts, saved on Return or Save.
    @State private var modelDraft = ""
    @State private var endpointModelDraft = ""
    /// A fixture (`-settingsFixture`) draws the page with no server; changes apply locally.
    private let fixture: PhoneSettings?
    /// False when pushed (from "All projects"): the back button closes it, so no Done.
    private let closable: Bool

    init(fixture: PhoneSettings? = nil, closable: Bool = true) {
        self.fixture = fixture
        self.closable = closable
        _settings = State(initialValue: fixture)
        _modelDraft = State(initialValue: fixture?.orchestrator.model ?? "")
        _endpointModelDraft = State(initialValue: fixture?.orchestrator.endpoint.model ?? "")
    }

    var body: some View {
        List {
            if let s = settings {
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.warning).font(.footnote) }
                        .listRowBackground(Theme.surface1)
                }
                agentsSection(s)
                orchestratorSection(s)
                sandboxSection(s)
                Section {
                    NavigationLink { PhoneKeysView() } label: { Label("Keys & secrets", systemImage: "key") }
                } footer: {
                    Text("Which keys the server has and where they live. Read-only on the phone.")
                }
                .listRowBackground(Theme.surface1)
                Section {} footer: {
                    Text("Endpoint URLs, tokens, API keys and the Instabox sign-in stay on the Mac: Settings → Orchestrator and Settings → Instabox.")
                }
            } else if let loadError {
                Section {
                    Label(loadError, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.footnote)
                    Button("Try again") { Task { await load() } }
                }
                .listRowBackground(Theme.surface1)
            } else {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.sheet)
        .disabled(busy && settings == nil)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { if busy { ProgressView() } else { Text("Settings").font(.headline) } }
            if closable { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
        }
        .refreshable { await load() }
        .task { if fixture == nil { await load() } }
    }

    // MARK: Sections

    private func agentsSection(_ s: PhoneSettings) -> some View {
        Section {
            kindPicker("New agents", s, s.agents.orchestrator) { var u = PhoneSettingsUpdate(); u.orchestratorKind = $0; return u }
            kindPicker("New Workers", s, s.agents.worker) { var u = PhoneSettingsUpdate(); u.workerKind = $0; return u }
        } header: {
            Text("Agents")
        } footer: {
            Text("The harness a new Session, Project or Worker starts on when nobody picks one. Changing it moves open local sessions over when they're idle. Cloud Sessions run Claude Code.")
        }
        .listRowBackground(Theme.surface1)
    }

    private func kindPicker(_ title: String, _ s: PhoneSettings, _ current: TabAgentKind, _ update: @escaping (TabAgentKind) -> PhoneSettingsUpdate) -> some View {
        Picker(title, selection: Binding(get: { current }, set: { kind in save(update(kind)) })) {
            ForEach(s.agentKinds.compactMap(TabAgentKind.init(rawValue:)), id: \.self) { Text($0.displayName).tag($0) }
        }
        .foregroundStyle(Theme.text)
    }

    @ViewBuilder private func orchestratorSection(_ s: PhoneSettings) -> some View {
        let o = s.orchestrator
        Section {
            Picker("Harness", selection: Binding(get: { o.harness }, set: { h in
                var u = PhoneSettingsUpdate()
                u.harness = h
                save(u)
            })) {
                ForEach(o.harnesses, id: \.self) { Text(PhoneSettings.harnessName($0)).tag($0) }
            }
            .foregroundStyle(Theme.text)

            if o.harness == "claude" {
                LabeledContent("Provider", value: o.endpoint.provider)
                if o.endpoint.provider != "Anthropic" {
                    LabeledContent("Token", value: o.endpoint.tokenSet ? "Saved on the Mac" : "Not set")
                }
                modelField(
                    placeholder: "Claude default",
                    text: $endpointModelDraft,
                    saved: o.endpoint.model ?? "",
                    locked: o.endpoint.modelPinned
                ) { var u = PhoneSettingsUpdate(); u.endpointModel = $0; return u }
            } else {
                if o.harness == "eve" {
                    LabeledContent("Provider", value: o.eve.provider)
                    LabeledContent("API key", value: o.eve.keySet ? "Set on the Mac" : "Not set")
                }
                modelField(
                    placeholder: o.harness == "eve" ? o.eve.defaultModel : "\(PhoneSettings.harnessName(o.harness)) default",
                    text: $modelDraft,
                    saved: o.model ?? "",
                    locked: false
                ) { var u = PhoneSettingsUpdate(); u.model = $0; return u }
            }
        } header: {
            Text("Workspace agent")
        } footer: {
            Text(orchestratorNote(s))
        }
        .listRowBackground(Theme.surface1)
    }

    private func orchestratorNote(_ s: PhoneSettings) -> String {
        let o = s.orchestrator
        var parts: [String] = []
        switch o.harness {
        case "claude": parts.append("Claude Code on the Agent SDK: your skills, hooks and Needs-you cards.")
        case "codex": parts.append("Codex through acpx, on your ChatGPT login.")
        case "devin": parts.append("Devin through acpx, on your Devin login.")
        case "eve": parts.append("Vercel eve on an OpenAI-compatible model. Leave the model empty for \(o.eve.defaultModel).")
        default: break
        }
        if o.harness == "eve" && !o.eve.keySet { parts.append("No API key is set on the Mac yet, so eve can't answer.") }
        if o.endpoint.modelPinned && o.harness == "claude" { parts.append("The model is set by the server's environment.") }
        parts.append("Applies at the end of the current turn; a harness switch carries the conversation over.")
        return parts.joined(separator: " ")
    }

    /// A model id: Return or Save sends it (empty = the default); the server checks it is a plain id.
    private func modelField(placeholder: String, text: Binding<String>, saved: String, locked: Bool,
                            update: @escaping (PhoneSettingsUpdate.ModelField) -> PhoneSettingsUpdate) -> some View {
        let draft = text.wrappedValue.trimmingCharacters(in: .whitespaces)
        let commit = {
            guard draft != saved else { return }
            save(update(draft.isEmpty ? .clear : .set(draft)))
        }
        return HStack {
            Text("Model").foregroundStyle(Theme.text)
            TextField(placeholder, text: text)
                .multilineTextAlignment(.trailing)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.callout.monospaced())
                .submitLabel(.done)
                .onSubmit(commit)
                .disabled(locked)
            if draft != saved && !locked {
                Button("Save", action: commit).buttonStyle(.borderless).font(.callout.weight(.semibold))
            }
        }
    }

    @ViewBuilder private func sandboxSection(_ s: PhoneSettings) -> some View {
        if let b = s.sandbox {
            Section {
                LabeledContent("Instabox", value: !b.installed ? "Not installed" : b.signedIn ? "Signed in" : "Signed out")
                LabeledContent("GitHub", value: b.githubSet ? "Connected" : "Not connected")
                LabeledContent("Claude", value: b.claudeSet ? "Connected" : "Not connected")
                Toggle("Run every Session in Instabox", isOn: Binding(get: { b.enabled }, set: { on in
                    var u = PhoneSettingsUpdate()
                    u.sandboxEnabled = on
                    save(u)
                }))
                // It can always be turned off.
                .disabled(!b.ready && !b.enabled)
                Stepper(value: Binding(get: { b.maxBoxes }, set: { n in
                    var u = PhoneSettingsUpdate()
                    u.maxBoxes = n
                    save(u)
                }), in: 1 ... b.maxBoxesLimit) {
                    LabeledContent("Boxes at once", value: "\(b.maxBoxes)")
                }
                Stepper(value: Binding(get: { b.dailyUsd }, set: { v in
                    var u = PhoneSettingsUpdate()
                    u.dailyUsd = v
                    save(u)
                }), in: 1 ... b.dailyUsdLimit, step: 1) {
                    LabeledContent("Daily spend limit", value: b.dailyUsd.formatted(.currency(code: "USD")))
                }
                if let err = b.error {
                    Label(err, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.warning).font(.footnote)
                }
            } header: {
                Text("Sandbox")
            } footer: {
                Text(sandboxNote(b))
            }
            .listRowBackground(Theme.surface1)
            .foregroundStyle(Theme.text)
        }
    }

    private func sandboxNote(_ b: PhoneSettings.Sandbox) -> String {
        var parts: [String] = []
        if !b.ready && !b.enabled {
            parts.append("Sign in and add the GitHub and Claude tokens on the Mac (Settings → Instabox) to turn this on.")
        } else {
            parts.append("New Sessions run Claude Code in their own cloud box and deliver a PR. Work that needs the Mac (Xcode, simulators) stays local.")
        }
        if let n = b.boxes { parts.append("\(n) running or paused now.") }
        parts.append("Past either limit no new box starts; running ones carry on.")
        return parts.joined(separator: " ")
    }

    // MARK: Network

    private func load() async {
        guard let client = store.client else { return }
        do {
            apply(try await client.phoneSettings())
            loadError = nil
        } catch is CancellationError {
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func apply(_ s: PhoneSettings) {
        settings = s
        modelDraft = s.orchestrator.model ?? ""
        endpointModelDraft = s.orchestrator.endpoint.model ?? ""
    }

    /// Optimistic: the page shows the pick at once; the server's answer (or, on a refusal, a fresh read) replaces it.
    private func save(_ update: PhoneSettingsUpdate) {
        guard let current = settings else { return }
        settings = PhoneSettingsView.preview(current, update)
        error = nil
        if fixture != nil { apply(settings!); return }
        guard let client = store.client else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                apply(try await client.setPhoneSettings(update))
            } catch {
                self.error = error.localizedDescription
                if let fresh = try? await client.phoneSettings() { apply(fresh) } else { apply(current) }
            }
        }
    }

    /// What the page shows while a change is on its way (and what a fixture keeps).
    static func preview(_ s: PhoneSettings, _ u: PhoneSettingsUpdate) -> PhoneSettings {
        var n = s
        if let k = u.orchestratorKind { n.agents.orchestrator = k }
        if let k = u.workerKind { n.agents.worker = k }
        if let h = u.harness, h != n.orchestrator.harness {
            n.orchestrator.harness = h
            n.orchestrator.model = nil
        }
        switch u.model { case .keep: break; case .clear: n.orchestrator.model = nil; case let .set(m): n.orchestrator.model = m }
        switch u.endpointModel { case .keep: break; case .clear: n.orchestrator.endpoint.model = nil; case let .set(m): n.orchestrator.endpoint.model = m }
        if let on = u.sandboxEnabled { n.sandbox?.enabled = on }
        if let v = u.maxBoxes { n.sandbox?.maxBoxes = v }
        if let v = u.dailyUsd { n.sandbox?.dailyUsd = v }
        return n
    }
}

#if DEBUG
/// `-settingsFixture [claude|eve|signed-out]`: the Settings page on made-up settings, no server, for screenshots.
enum PhoneSettingsFixtures {
    static func settings(_ name: String) -> PhoneSettings {
        var s = PhoneSettings(
            agents: HarnessSettings(orchestrator: .claude, worker: .codex),
            agentKinds: ["claude", "codex", "opencode", "devin"],
            orchestrator: .init(
                harness: "claude", driver: "sdk", harnesses: ["claude", "codex", "devin", "eve"], model: nil,
                endpoint: .init(provider: "api.z.ai", model: "GLM-5.3", tokenSet: true, modelPinned: false),
                eve: .init(defaultModel: "subq-savant-1.4", provider: "api.subq.ai", keySet: true)
            ),
            sandbox: .init(installed: true, signedIn: true, githubSet: true, claudeSet: true, ready: true, enabled: true,
                           maxBoxes: 4, dailyUsd: 5, maxBoxesLimit: 50, dailyUsdLimit: 500, boxes: 2, error: nil)
        )
        switch name {
        case "eve":
            s.orchestrator.harness = "eve"
            s.orchestrator.driver = "eve"
            s.orchestrator.model = "gpt-5.2-mini"
        case "signed-out":
            s.sandbox = .init(installed: true, signedIn: false, githubSet: false, claudeSet: false, ready: false, enabled: false,
                              maxBoxes: 4, dailyUsd: 5, maxBoxesLimit: 50, dailyUsdLimit: 500, boxes: nil, error: nil)
        default: break
        }
        return s
    }
}
#endif
