import Foundation

// The load guard on the Mac (server/src/system/, docs/API.md "Load guard"): `AppStore.systemLoad` comes from
// `GET /system/load` on every (re)connect and the SSE `load` event after; the system cards (disk almost full,
// simulator hygiene, orphaned heavy work) live in `attention` under the scope "system", like the idea cards, and show in
// Overview's Needs you. An orphan card's Stop (`POST /system/orphans/stop`) is the only thing that ever signals a process.
// This Mac's `ProcessInfo.thermalState` is relayed to a local server (`POST /system/thermal`) on connect and on change.

enum SystemCards {
    static let scope = "system"
}

extension AttentionItem {
    /// A load guard card: report-only, dismiss is its one action (an orphan card also has Stop).
    var isSystemCard: Bool { workspaceId == SystemCards.scope }

    /// An orphan card the user can Stop (`actions` has `stop`).
    var canStopOrphan: Bool { isSystemCard && orphan != nil && actions.contains("stop") }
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

    /// The orphan card's Stop: SIGTERM to that process group (the server checks it is still the same process first).
    func stopOrphan(pgid: Int) async throws -> OrphanStopResult {
        do {
            return try await send(OrphanStopResult.self, "POST", "system/orphans/stop", body: ["pgid": pgid])
        } catch APIError.http(status: 409, body: let body) {
            if let r = try? JSONDecoder().decode(OrphanStopResult.self, from: Data(body.utf8)) { return r }
            throw APIError.http(status: 409, body: body)
        }
    }

    /// The hard local-agent limit's queue actions (`POST /system/slots/cancel`, `/move-to-cloud`) and the limit setting
    /// (`PUT /system/slots/limit`, nil = the default).
    func slotAction(_ action: String, id: String, override: Bool = false) async throws -> SlotActionResult {
        struct Body: Encodable { var id: String; var override: Bool? }
        do {
            return try await send(SlotActionResult.self, "POST", "system/slots/\(action)", body: Body(id: id, override: override ? true : nil), timeout: APIClient.slowTimeout)
        } catch APIError.http(status: 409, body: let body) {
            if let r = try? JSONDecoder().decode(SlotActionResult.self, from: Data(body.utf8)) { return r }
            throw APIError.http(status: 409, body: body)
        }
    }

    func setLocalLimit(_ limit: Int?) async throws -> LocalSlots {
        try await send(LocalSlots.self, "PUT", "system/slots/limit", body: LimitBody(limit: limit))
    }

    func relayThermal(_ state: ThermalLevel) async throws {
        try await raw("POST", "system/thermal", body: ["state": state.rawValue])
    }
}

/// `{"limit": 3}` or `{"limit": null}` (the default): null has to be sent, not left out.
private struct LimitBody: Encodable {
    var limit: Int?
    enum CodingKeys: String, CodingKey { case limit }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let limit { try c.encode(limit, forKey: .limit) } else { try c.encodeNil(forKey: .limit) }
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

    /// Cancel a queued local launch, or start it in a cloud box instead (`action`: `cancel` or `move-to-cloud`).
    func slotQueueAction(_ action: String, _ item: SlotQueueItem, override: Bool = false) async {
        guard !demo else { return }
        do {
            let r = try await api.slotAction(action, id: item.id, override: override)
            systemLoad?.slots = r.slots
            toast = r.ok ? (action == "cancel" ? "Cancelled \(item.label)" : "Moving \(item.label) to the cloud… the Workspace agent is told when it is done") : (r.error ?? "Couldn't do that")
        } catch {
            toast = "Couldn't update the queue: \(error.localizedDescription)"
        }
    }

    /// Settings → "Local agents at once". nil goes back to the default for this Mac.
    func setLocalAgentLimit(_ limit: Int?) async {
        guard !demo else { return }
        do { systemLoad?.slots = try await api.setLocalLimit(limit) } catch { toast = "Couldn't save the limit: \(error.localizedDescription)" }
    }

    /// Stop on an orphan card: the user's click is the only trigger. The card goes when the server confirms.
    func stopOrphan(_ item: AttentionItem) async {
        guard let o = item.orphan, !demo else { return }
        do {
            let r = try await api.stopOrphan(pgid: o.pgid)
            if r.ok {
                hideOptimistically(item.id)
                toast = "Stopped \(o.label) (process group \(o.pgid))"
            } else {
                toast = "Didn't stop \(o.label): \(r.error ?? "refused")"
            }
        } catch {
            toast = "Couldn't stop \(o.label): \(error.localizedDescription)"
        }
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
