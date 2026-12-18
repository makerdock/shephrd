import SwiftUI

/// Settings → General → Agents, the Supervisor's harness and model (`GET`/`PUT /api/supervisor/harness`), next to the
/// Workspace agent model block. Same parts: `SettingsSegmented` for the harness (instant save, like "Primary agent"),
/// and the Workspace agent's model menu (`WorkspaceAgentModelSection.menuOptions`) with an "Other…" text field.
///
/// A switch of harness clears the model (an id from one harness means nothing to another). A change lands at the
/// Supervisor's next turn boundary, never mid-turn. The model list is the Workspace agent's own
/// (`GET /api/orchestrator/models`) and is used only when it was reported for the same harness; otherwise the model is a
/// text field whose placeholder is the server's `defaultModel`. No model names live in the app.
///
/// A server from before the route (404) gets one "Not available on this server" row; offline keeps what was shown.
struct SupervisorHarnessSection: View {
    @Environment(AppStore.self) private var store
    var harness: SupervisorHarnessStore
    @State private var models: [OrchestratorModelOption] = []
    @State private var typed = ""
    @State private var typing = false
    @State private var busy = false
    @State private var saveError: String?
    /// Off-screen renders draw the section from fixtures: no `.task`, no server.
    private let snapshot: Bool

    init(harness: SupervisorHarnessStore, previewModels: [OrchestratorModelOption]? = nil, previewTyped: String? = nil,
         previewError: String? = nil) {
        self.harness = harness
        snapshot = previewModels != nil
        _models = State(initialValue: previewModels ?? [])
        _typed = State(initialValue: previewTyped ?? harness.status?.model ?? "")
        _saveError = State(initialValue: previewError)
    }

    /// The Supervisor's chat state carries the non-fatal `warning` (a rejected model that fell back to the default).
    private var warning: String? {
        let w = store.workspaceAgents[Supervisor.id]?.warning
        return w?.isEmpty == false ? w : nil
    }

    var body: some View {
        Group {
            switch harness.availability {
            case .loading:
                SettingsSection(title: "Supervisor agent") { SettingsSkeleton(rows: 2) }
            case .unsupported:
                SettingsSection(title: "Supervisor agent") {
                    SettingsRow(icon: "eye", title: "Harness and model", subtitle: "Not available on this server. Update the server to choose the Supervisor's harness.")
                }
            case .available:
                if let s = harness.status { content(s) }
            }
            if let e = harness.readError {
                HStack(alignment: .top, spacing: 8) {
                    SettingsNotice(text: "Couldn't read the Supervisor's harness: \(e)")
                    Button("Retry") { Task { await reload() } }.buttonStyle(.settingsGhost)
                }
            }
        }
        .environment(\.renderingSnapshot, snapshot)
        .motion(value: harness.availability)
        .motion(value: harness.status)
        .motion(value: saveError)
        .motion(value: warning)
        .motion(Motion.quick, value: busy)
        .task(id: store.serverId) {
            guard !snapshot, !store.demo else { return }
            await reload()
        }
        .task(id: harness.status?.harness ?? "") {
            guard !snapshot, harness.status != nil else { return }
            let list = try? await store.api.orchestratorModels()
            models = Self.models(from: list, forHarness: harness.status?.harness)
        }
        .onChange(of: harness.status) { _, next in
            guard !snapshot else { return }
            typed = next?.model ?? ""
            typing = false
        }
    }

    // MARK: Content

    @ViewBuilder private func content(_ s: SupervisorHarnessStatus) -> some View {
        SettingsSection(title: "Supervisor agent", footer: "Runs the Supervisor chat in Overview. A change applies at its next turn, not mid-turn. Switching harness resets the model to that harness's default.") {
            SettingsRow(icon: "eye", title: "Harness", subtitle: "Claude Code by default") {
                SettingsSegmented("Supervisor harness", selection: Binding(
                    get: { s.harness ?? "claude" },
                    set: { id in switchHarness(to: id, from: s) }
                ), options: SupervisorHarnessStatus.harnesses.map { ($0.id, $0.title) })
            }
            SettingsRow(icon: "cpu", title: "Model", subtitle: "Running: \(clippedModelName(s.runningModel(), limit: 44))") {
                modelControl(s)
            }
        }
        .disabled(busy)
        if let warning { SettingsNotice(text: warning) }
        if let saveError { SettingsNotice(text: saveError) }
    }

    private var listed: [OrchestratorModelOption] { models }

    /// The Workspace agent's list is that harness's: usable for the Supervisor only when it is the same one.
    static func models(from list: OrchestratorModelList?, forHarness harness: String?) -> [OrchestratorModelOption] {
        guard let list, list.harness.rawValue == (harness ?? "claude") else { return [] }
        return list.models
    }

    @ViewBuilder private func modelControl(_ s: SupervisorHarnessStatus) -> some View {
        if listed.isEmpty || typing {
            HStack(spacing: 8) {
                TextField(clippedModelName(s.runningModel()), text: $typed)
                    .frame(width: 200)
                    .onSubmit { saveModel(typed, from: s) }
                if typed.trimmingCharacters(in: .whitespaces) != (s.model ?? "") {
                    Button("Save") { saveModel(typed, from: s) }.buttonStyle(.settingsPrimary)
                        .motionTransition(Motion.item)
                } else if typing {
                    Button("List") { typing = false }.buttonStyle(.settingsGhost)
                }
            }
        } else {
            SettingsMenuPicker("Supervisor model", selection: Binding(
                get: { s.model ?? "" },
                set: { choice in
                    if choice == WorkspaceAgentModelSection.otherId { typing = true } else { saveModel(choice, from: s) }
                }
            ), options: Self.menuOptions(models: listed, current: s.model ?? "", defaultModel: s.defaultModel))
        }
    }

    /// The Workspace agent's menu rows with long ids clipped for the pill: "Default (claude-fable-5-2)", the list, the
    /// current value when unlisted, "Other…".
    static func menuOptions(models: [OrchestratorModelOption], current: String, defaultModel: String?) -> [(value: String, title: String)] {
        WorkspaceAgentModelSection.menuOptions(models: models, current: current,
                                               defaultTitle: defaultModel.map { "Default (\(clippedModelName($0)))" } ?? "Default")
            .map { ($0.value, clippedModelName($0.title)) }
    }

    // MARK: Saves

    private func reload() async {
        await harness.refresh { try await store.api.supervisorHarness() }
        typed = harness.status?.model ?? ""
    }

    private func switchHarness(to id: String, from s: SupervisorHarnessStatus) {
        guard id != (s.harness ?? "claude") else { return }
        save(.switching(to: id), optimistic: SupervisorHarnessStatus(driver: SupervisorHarnessStatus.driver(for: id), harness: id, model: nil, defaultModel: nil), previous: s)
    }

    private func saveModel(_ value: String, from s: SupervisorHarnessStatus) {
        let want = value.trimmingCharacters(in: .whitespaces)
        guard want != (s.model ?? "") else { return }
        var next = s
        next.model = want.isEmpty ? nil : want
        save(.model(want), optimistic: next, previous: s)
    }

    /// Optimistic, then the PUT answers what is stored; a failed save puts the previous status back and says why.
    private func save(_ update: SupervisorHarnessUpdate, optimistic: SupervisorHarnessStatus, previous: SupervisorHarnessStatus) {
        guard !snapshot else { return }
        harness.show(optimistic)
        busy = true
        saveError = nil
        Task {
            defer { busy = false }
            do {
                harness.apply(try await store.api.setSupervisorHarness(update))
            } catch {
                harness.show(previous)
                typed = previous.model ?? ""
                saveError = AddWorkspaceSheet.message(error)
            }
        }
    }
}
