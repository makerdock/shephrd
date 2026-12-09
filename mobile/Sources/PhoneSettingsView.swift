import SwiftUI

/// Settings on the phone (⋯ → Settings), laid out like the Mac's Settings window and after T3 Code's: a hub of rows, each
/// with an icon tile, a title and a one-line summary of its current value, and a page behind each (Agents, Workspace
/// agent, Sandbox, Keys & secrets). One route pair, `GET`/`PUT /api/settings/phone` (docs/API.md "Phone settings"), both allowlisted:
///
/// - **Agents**: the primary harness for new agents and new Workers (the Mac's Settings → General).
/// - **Workspace agent**: its harness (Claude Code, Codex, Devin, eve) and model (Settings → Orchestrator). On Claude the
///   model is the endpoint's; the endpoint itself (host shown, never editable here) and its token stay on the Mac.
/// - **Sandbox**: Instabox's "Run every Session in Instabox", boxes at once and the daily spend cap (Settings → Instabox).
///   Signing in and the GitHub / Claude tokens stay on the Mac; the phone sees only "Connected / Not connected".
///
/// Stable while loading: the hub and every page draw all their rows from the first frame (placeholders until the settings
/// arrive), so nothing appears, vanishes or moves when the data lands. Every change is sent at once, optimistic, and the
/// server's answer replaces the page; a refusal (an unknown model id, a cap out of range, Instabox not ready) puts the
/// stored settings back and shows the server's words in a banner under the title.
struct PhoneSettingsView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var model: PhoneSettingsModel
    /// False when pushed (from "All projects"): the back button closes it, so no Done.
    private let closable: Bool

    init(fixture: PhoneSettings? = nil, closable: Bool = true, stayLoading: Bool = false) {
        self.closable = closable
        _model = State(initialValue: PhoneSettingsModel(fixture: fixture, stayLoading: stayLoading))
    }

    var body: some View {
        let s = model.settings
        SettingsScroll {
            SettingsLede(text: s.map(lede) ?? "Claude Code for new agents. Workspace agent on Claude Code.", saving: model.busy, loaded: s != nil)
            if let message = model.loadError ?? model.error {
                SettingsBanner(text: message, retry: model.loadError == nil ? nil : { Task { await model.load() } })
            }
            SettingsGroup {
                SettingsNavRow(icon: "person.2", title: "Agents", subtitle: s.map(agentsSummary), loaded: s != nil) {
                    AgentsPage(model: model)
                }
                SettingsNavRow(icon: "cpu", title: "Workspace agent", subtitle: s.map(orchestratorSummary), loaded: s != nil) {
                    WorkspaceAgentPage(model: model)
                }
            }
            if s == nil || s?.sandbox != nil {
                SettingsGroup {
                    SettingsNavRow(icon: "shippingbox", title: "Sandbox", subtitle: s?.sandbox.map(sandboxSummary), loaded: s != nil) {
                        SandboxPage(model: model)
                    }
                }
            }
            SettingsGroup(footer: "Endpoint URLs, tokens, API keys and the Instabox sign-in stay on the Mac: Settings → Orchestrator and Settings → Instabox.") {
                SettingsNavRow(icon: "key", title: "Keys & secrets", subtitle: "Read-only on the phone", loaded: true) { PhoneKeysView() }
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            if closable { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
        }
        .refreshable { await model.load() }
        .task { model.store = store; await model.loadIfNeeded() }
        // Loaded, a banner arriving or leaving, a save starting or landing: all through `Motion`.
        .motion(value: s != nil)
        .motion(value: model.loadError ?? model.error)
    }

    /// The status sentence under the title.
    private func lede(_ s: PhoneSettings) -> String {
        var parts = ["\(s.agents.orchestrator.displayName) for new agents.", "Workspace agent on \(PhoneSettings.harnessName(s.orchestrator.harness))."]
        if let b = s.sandbox { parts.append(b.enabled ? "Sessions run in Instabox." : "Sandbox off.") }
        return parts.joined(separator: " ")
    }

    private func agentsSummary(_ s: PhoneSettings) -> String {
        "\(s.agents.orchestrator.displayName) · Workers on \(s.agents.worker.displayName)"
    }

    private func orchestratorSummary(_ s: PhoneSettings) -> String {
        let o = s.orchestrator
        let model = o.harness == "claude" ? o.endpoint.model : o.model
        return [PhoneSettings.harnessName(o.harness), model].compactMap { $0 }.joined(separator: " · ")
    }

    private func sandboxSummary(_ b: PhoneSettings.Sandbox) -> String {
        if !b.installed { return "Not installed on the Mac" }
        if !b.signedIn { return "Signed out on the Mac" }
        return b.enabled ? "On · up to \(b.maxBoxes) boxes · \(b.dailyUsd.formatted(.currency(code: "USD")))/day" : "Off"
    }
}

// MARK: Model

/// The page's state, shared by the hub and the pages pushed from it.
@MainActor @Observable
final class PhoneSettingsModel {
    var settings: PhoneSettings?
    var loadError: String?
    var error: String?
    var busy = false
    /// The model fields' drafts, saved on Return or Save.
    var modelDraft = ""
    var endpointModelDraft = ""
    weak var store: MobileStore?
    /// A fixture (`-settingsFixture`) draws the page with no server; changes apply locally.
    private let fixture: PhoneSettings?
    private let stayLoading: Bool

    init(fixture: PhoneSettings?, stayLoading: Bool) {
        self.fixture = fixture
        self.stayLoading = stayLoading
        if let fixture { apply(fixture) }
    }

    // MARK: Network

    func loadIfNeeded() async {
        guard fixture == nil, !stayLoading else { return }
        await load()
    }

    func load() async {
        guard fixture == nil, !stayLoading, let client = store?.client else { return }
        do {
            apply(try await client.phoneSettings())
            loadError = nil
        } catch is CancellationError {
        } catch {
            loadError = error.localizedDescription
        }
    }

    func apply(_ s: PhoneSettings) {
        settings = s
        modelDraft = s.orchestrator.model ?? ""
        endpointModelDraft = s.orchestrator.endpoint.model ?? ""
    }

    /// Optimistic: the page shows the pick at once; the server's answer (or, on a refusal, a fresh read) replaces it.
    func save(_ update: PhoneSettingsUpdate) {
        guard let current = settings else { return }
        settings = Self.preview(current, update)
        error = nil
        if fixture != nil { apply(settings!); return }
        guard let client = store?.client else { return }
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

// MARK: Pages

// MARK: Sections

struct AgentsPage: View {
    let model: PhoneSettingsModel

    var body: some View {
        let s = model.settings
        SettingsScroll {
            SettingsLede(text: s.map { "\($0.agents.orchestrator.displayName) for Sessions and Projects, \($0.agents.worker.displayName) for Workers." } ?? "Claude Code for Sessions and Projects, Codex for Workers.",
                         saving: model.busy, loaded: s != nil)
            if let e = model.error { SettingsBanner(text: e, retry: nil) }
            SettingsGroup(footer: "The harness a new Session, Project or Worker starts on when nobody picks one. Changing it moves open local sessions over when they're idle. Cloud Sessions run Claude Code.") {
                SettingsRow(icon: "person", title: "New agents", subtitle: "Sessions and Projects") {
                    picker(s, s?.agents.orchestrator) { var u = PhoneSettingsUpdate(); u.orchestratorKind = $0; return u }
                }
                SettingsRow(icon: "hammer", title: "New Workers", subtitle: "Started by an agent") {
                    picker(s, s?.agents.worker) { var u = PhoneSettingsUpdate(); u.workerKind = $0; return u }
                }
            }
        }
        .navigationTitle("Agents").navigationBarTitleDisplayMode(.large)
        .motion(value: model.error)
    }

    private func picker(_ s: PhoneSettings?, _ current: TabAgentKind?, _ update: @escaping (TabAgentKind) -> PhoneSettingsUpdate) -> some View {
        SettingsMenu(
            options: (s?.agentKinds.compactMap(TabAgentKind.init(rawValue:)) ?? []).map { ($0.displayName, $0) },
            selection: current, placeholder: "Claude Code"
        ) { model.save(update($0)) }
    }
}

struct WorkspaceAgentPage: View {
    @Bindable var model: PhoneSettingsModel

    var body: some View {
        let o = model.settings?.orchestrator
        SettingsScroll {
            SettingsLede(text: o.map { [PhoneSettings.harnessName($0.harness), $0.harness == "claude" ? $0.endpoint.model : $0.model].compactMap { $0 }.joined(separator: " · ") + "." } ?? "Claude Code · default.",
                         needs: o.flatMap { $0.harness == "eve" && !$0.eve.keySet ? "No API key on the Mac." : nil },
                         saving: model.busy, loaded: o != nil)
            if let e = model.error { SettingsBanner(text: e, retry: nil) }
            SettingsGroup(footer: model.settings.map(note)) {
                SettingsRow(icon: "cpu", title: "Harness") {
                    SettingsMenu(options: (o?.harnesses ?? []).map { (PhoneSettings.harnessName($0), $0) }, selection: o?.harness, placeholder: "Claude Code") { h in
                        var u = PhoneSettingsUpdate()
                        u.harness = h
                        model.save(u)
                    }
                }
                if o?.harness == "claude" || o == nil {
                    SettingsRow(icon: "network", title: "Provider") { SettingsValue(o?.endpoint.provider ?? "api.example.com", loaded: o != nil) }
                    if let o, o.endpoint.provider != "Anthropic" {
                        SettingsRow(icon: "key", title: "Token") { SettingsValue(o.endpoint.tokenSet ? "Saved on the Mac" : "Not set", tone: o.endpoint.tokenSet ? nil : Theme.needsText) }
                    }
                    SettingsRow(icon: "textformat", title: "Model") {
                        ModelField(placeholder: "Claude default", text: $model.endpointModelDraft, saved: o?.endpoint.model ?? "",
                                   locked: o?.endpoint.modelPinned ?? false, loaded: o != nil) { var u = PhoneSettingsUpdate(); u.endpointModel = $0; return u } save: { model.save($0) }
                    }
                } else if let o {
                    if o.harness == "eve" {
                        SettingsRow(icon: "network", title: "Provider") { SettingsValue(o.eve.provider) }
                        SettingsRow(icon: "key", title: "API key") { SettingsValue(o.eve.keySet ? "Set on the Mac" : "Not set", tone: o.eve.keySet ? nil : Theme.needsText) }
                    }
                    SettingsRow(icon: "textformat", title: "Model") {
                        ModelField(placeholder: o.harness == "eve" ? o.eve.defaultModel : "\(PhoneSettings.harnessName(o.harness)) default",
                                   text: $model.modelDraft, saved: o.model ?? "", locked: false, loaded: true) { var u = PhoneSettingsUpdate(); u.model = $0; return u } save: { model.save($0) }
                    }
                }
            }
        }
        .navigationTitle("Workspace agent").navigationBarTitleDisplayMode(.large)
        .motion(value: model.error)
        .motion(value: o?.harness)
    }

    private func note(_ s: PhoneSettings) -> String {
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
}

/// A model id: Return or Save sends it (empty = the default); the server checks it is a plain id. The Save slot is always
/// there (invisible until the draft differs), so the field doesn't resize while typing.
private struct ModelField: View {
    let placeholder: String
    @Binding var text: String
    let saved: String
    let locked: Bool
    let loaded: Bool
    let update: (PhoneSettingsUpdate.ModelField) -> PhoneSettingsUpdate
    let save: (PhoneSettingsUpdate) -> Void

    var body: some View {
        let draft = text.trimmingCharacters(in: .whitespaces)
        let dirty = draft != saved && !locked
        let commit = {
            guard draft != saved else { return }
            save(update(draft.isEmpty ? .clear : .set(draft)))
        }
        HStack(spacing: 10) {
            TextField(placeholder, text: $text)
                .multilineTextAlignment(.trailing)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.callout.monospaced())
                .lineLimit(1)
                .submitLabel(.done)
                .onSubmit(commit)
                .disabled(locked || !loaded)
                .foregroundStyle(locked ? Theme.text3 : Theme.text)
                .frame(maxWidth: 200)
            Button("Save", action: commit).buttonStyle(CapsuleButtonStyle(filled: true, height: 30)).opacity(dirty ? 1 : 0).disabled(!dirty)
                .motion(Motion.quick, value: dirty)
        }
        .redacted(reason: loaded ? [] : .placeholder)
    }
}

struct SandboxPage: View {
    let model: PhoneSettingsModel

    var body: some View {
        let b = model.settings?.sandbox
        SettingsScroll {
            SettingsLede(text: b.map { !$0.installed ? "Instabox isn't installed on the Mac." : !$0.signedIn ? "Signed out on the Mac." : $0.enabled ? "On: up to \($0.maxBoxes) boxes, \($0.dailyUsd.formatted(.currency(code: "USD").precision(.fractionLength(0 ... 2)))) a day." : "Off. Sessions run on the Mac." } ?? "On: up to 4 boxes, $5 a day.",
                         saving: model.busy)
            if let e = model.error { SettingsBanner(text: e, retry: nil) }
            SettingsGroup(title: "Account") {
                SettingsRow(icon: "shippingbox", title: "Instabox") {
                    SettingsStatus(b.map { !$0.installed ? "Not installed" : $0.signedIn ? "Signed in" : "Signed out" } ?? "Signed in", ok: b.map { $0.installed && $0.signedIn })
                }
                SettingsRow(icon: "chevron.left.forwardslash.chevron.right", title: "GitHub") { SettingsStatus(b.map { $0.githubSet ? "Connected" : "Not connected" } ?? "Connected", ok: b?.githubSet) }
                SettingsRow(icon: "sparkles", title: "Claude") { SettingsStatus(b.map { $0.claudeSet ? "Connected" : "Not connected" } ?? "Connected", ok: b?.claudeSet) }
            }
            SettingsGroup(title: "Limits", footer: b.map(note)) {
                SettingsRow(icon: "power", title: "Run every Session in Instabox") {
                    Toggle("", isOn: Binding(get: { b?.enabled ?? false }, set: { on in
                        var u = PhoneSettingsUpdate()
                        u.sandboxEnabled = on
                        model.save(u)
                    }))
                    .labelsHidden()
                    // It can always be turned off.
                    .disabled(b == nil || (!b!.ready && !b!.enabled))
                }
                SettingsRow(icon: "square.stack.3d.up", title: "Boxes at once") {
                    SettingsStepper(value: b?.maxBoxes ?? 1, range: 1 ... (b?.maxBoxesLimit ?? 50), step: 1, format: { "\($0)" }) { n in
                        var u = PhoneSettingsUpdate()
                        u.maxBoxes = n
                        model.save(u)
                    }
                    .disabled(b == nil)
                }
                SettingsRow(icon: "dollarsign.circle", title: "Daily spend limit") {
                    SettingsStepper(value: b?.dailyUsd ?? 1, range: 1 ... (b?.dailyUsdLimit ?? 500), step: 1, format: { $0.formatted(.currency(code: "USD").precision(.fractionLength(0 ... 2))) }) { v in
                        var u = PhoneSettingsUpdate()
                        u.dailyUsd = v
                        model.save(u)
                    }
                    .disabled(b == nil)
                }
            }
            if let err = b?.error { SettingsBanner(text: err, retry: nil) }
        }
        .redacted(reason: b == nil ? .placeholder : [])
        .navigationTitle("Sandbox").navigationBarTitleDisplayMode(.large)
        .motion(value: model.error)
        .motion(value: b == nil)
    }

    private func note(_ b: PhoneSettings.Sandbox) -> String {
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
}

#if DEBUG
/// `-settingsFixture <name> -settingsPage agents|agent|sandbox`: one page behind the hub, opened directly (no taps), for screenshots.
struct PhoneSettingsPageFixture: View {
    let page: String
    @State private var model: PhoneSettingsModel

    init(page: String, fixture: String) {
        self.page = page
        _model = State(initialValue: PhoneSettingsModel(fixture: PhoneSettingsFixtures.settings(fixture), stayLoading: false))
    }

    var body: some View {
        switch page {
        case "agents": AgentsPage(model: model)
        case "agent": WorkspaceAgentPage(model: model)
        default: SandboxPage(model: model)
        }
    }
}

/// `-settingsFixture [claude|eve|signed-out|long]` (`loading`: the page while its data loads): the Settings page on made-up settings, no server, for screenshots.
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
        case "long":
            // Worst case for the screenshots: very long provider and model, a big spend limit, many boxes.
            s.orchestrator.endpoint = .init(provider: "inference.internal.example-corp-with-a-very-long-hostname.ap-southeast-2.example.com",
                                            model: "zai-org/GLM-5.3-Instruct-Preview-2026-12-01-extended-context-128k", tokenSet: false, modelPinned: false)
            s.sandbox?.dailyUsd = 500
            s.sandbox?.maxBoxes = 50
            s.sandbox?.boxes = 48
            s.sandbox?.error = "Instabox answered with an error: the account's box quota is used up until the first of next month."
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
