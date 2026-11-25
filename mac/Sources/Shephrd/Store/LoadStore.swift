import Foundation

// The load guard on the Mac (server/src/system/, docs/API.md "Load guard"): `AppStore.systemLoad` comes from
// `GET /system/load` on every (re)connect and the SSE `load` event after; the system cards (disk almost full,
// simulator hygiene) live in `attention` under the scope "system", like the idea cards, and show in Overview's Needs you.
// This Mac's `ProcessInfo.thermalState` is relayed to a local server (`POST /system/thermal`) on connect and on change.

enum SystemCards {
    static let scope = "system"
}

extension AttentionItem {
    /// A load guard card: report-only, dismiss is its one action.
    var isSystemCard: Bool { workspaceId == SystemCards.scope }
}

extension APIClient {
    func systemLoad() async throws -> SystemLoad {
        try await send(SystemLoad.self, "GET", "system/load")
    }

    func systemAttention() async throws -> [AttentionItem] {
        try await send(DefaultEmpty<AttentionItem>.self, "GET", "attention/system").wrappedValue
    }

    func pauseAllAgents() async throws -> LoadActionResult {
        try await send(LoadActionResult.self, "POST", "system/load/pause-all", timeout: APIClient.slowTimeout)
    }

    func resumeAllAgents() async throws -> LoadActionResult {
        try await send(LoadActionResult.self, "POST", "system/load/resume-all", timeout: APIClient.slowTimeout)
    }

    func relayThermal(_ state: ThermalLevel) async throws {
        try await raw("POST", "system/thermal", body: ["state": state.rawValue])
    }
}

extension AppStore {
    /// The open system cards, newest first.
    var systemCards: [AttentionItem] { attentionItems(SystemCards.scope).sorted { $0.at > $1.at } }

    /// On every (re)connect: the reading, the system cards, and (for this Mac's own server) its thermal state.
    func loadSystemLoad() async {
        guard !demo else { return }
        let generation = serverGeneration
        if let l = try? await api.systemLoad(), generation == serverGeneration { systemLoad = l }
        if let cards = try? await api.systemAttention(), generation == serverGeneration { setAttention(cards, for: SystemCards.scope) }
        watchThermal()
        await relayThermal()
    }

    /// Pause all (`POST /system/load/pause-all`): every agent is asked to pause heavy work; spawns queue until Resume all.
    func pauseAllAgents() async {
        await loadAction("Paused", "Couldn't pause the agents") { try await $0.pauseAllAgents() }
    }

    /// Resume all: every paused agent is told to resume, and queued Sessions start.
    func resumeAllAgents() async {
        await loadAction("Resumed", "Couldn't resume the agents") { try await $0.resumeAllAgents() }
    }

    private func loadAction(_ done: String, _ failed: String, _ call: (APIClient) async throws -> LoadActionResult) async {
        guard !demo, !loadActionBusy else { return }
        loadActionBusy = true
        defer { loadActionBusy = false }
        do {
            let r = try await call(api)
            systemLoad = r.load
            toast = "\(done) \(Fmt.plural(r.sent.count, "agent"))"
        } catch {
            toast = "\(failed): \(error.localizedDescription)"
        }
    }

    /// Only this Mac's server is told this Mac's thermal state (a remote box has its own).
    private func relayThermal() async {
        guard !demo, !isRemote else { return }
        try? await api.relayThermal(ThermalLevel(ProcessInfo.processInfo.thermalState))
    }

    private func watchThermal() {
        guard thermalObserver == nil else { return }
        thermalObserver = NotificationCenter.default.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.relayThermal() }
        }
    }
}
