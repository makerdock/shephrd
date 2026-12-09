import Foundation
import Observation

// The Machines page's data (the sidebar header's server name, ⌘⇧M): one row per server this Mac holds, read from `GET /api/server` and
// `GET /api/machines` (`MachineList`, Models/Machines.swift) on each. It polls only while the page is on screen
// (`start`/`stop` from the view's appear/disappear), and a failing server becomes its row's reason, never a crash.

extension APIClient {
    /// `GET /machines`: this server, its paired devices, cloud boxes and NoMac (docs/API.md "Machines").
    func machines() async throws -> MachineList { try await send(MachineList.self, "GET", "machines") }
}

/// What the page reads from one server; `APIClient` is the real one, tests pass a stub.
protocol MachinesSource: Sendable {
    func serverInfo() async throws -> ServerInfo
    func machines() async throws -> MachineList
    /// `POST /lan/devices/:id/revoke` (the route Settings → Phone uses).
    func revokeDevice(_ id: String) async throws
    /// `POST /machines/boxes/:id/stop|resume` or `DELETE /machines/boxes/:id` (full scope; docs/API.md "Machines").
    func boxAction(_ boxId: String, _ action: MachineAction, force: Bool) async throws
    /// `POST /machines/nomac/stop`.
    func stopNomac() async throws
}

extension APIClient: MachinesSource {
    func revokeDevice(_ id: String) async throws { _ = try await revokeLanDevice(id) }

    func boxAction(_ boxId: String, _ action: MachineAction, force: Bool) async throws {
        let path = "machines/boxes/\(boxId)"
        switch action {
        case .stop: try await raw("POST", path + "/stop", body: MachineActionRequest(force: force))
        case .resume: try await raw("POST", path + "/resume", body: MachineActionRequest())
        case .delete: try await raw("DELETE", path, body: MachineActionRequest(force: force))
        default: break
        }
    }

    func stopNomac() async throws { try await raw("POST", "machines/nomac/stop", body: MachineActionRequest()) }
}

/// A box stop / delete the server refused because work would be lost: the page shows it and, if the user confirms, sends again with `force`.
struct BoxActionPrompt: Identifiable, Equatable {
    var id: String { "\(machineId):\(action.rawValue)" }
    var machineId: String
    var name: String
    var session: String?
    var action: MachineAction
    var lost: [String]
    var message: String
}

/// One server in the page's first section.
struct MachineServerRow: Identifiable, Equatable {
    var id: String
    var name: String
    /// `host:port`.
    var address: String
    var isRemote: Bool
    var version: String?
    /// The server's own load and Session count, from its `MachineList` (nil until it answered).
    var load: LoadLevel?
    var agents: Int?
    /// ms since 1970 (`ServerConnection.expiresAt`); nil for This Mac.
    var pairedUntil: Double?
    var expiry: PairExpiry?
    /// Why it can't be used right now; nil when it answered.
    var problem: ConnectionProblem?
    /// What the row says instead of the numbers when `problem` is set or the server never answered.
    var reason: String?
    var needsRepair: Bool
    /// Its last `MachineList`, for the sections below when it is the active server.
    var list: MachineList?

    var isReachable: Bool { problem == nil && reason == nil }
}

@Observable
@MainActor
final class MachinesStore {
    nonisolated static let interval: Duration = .seconds(15)

    private(set) var rows: [MachineServerRow] = []
    private(set) var loaded = false
    /// A poll loop is running (the page is visible).
    private(set) var polling = false
    /// The server this window shows (the page acts on it): set by the view.
    var activeId: String = ServerConnection.localId
    /// A failed revoke, for the page to show.
    var revokeError: String?
    /// A refused stop / delete waiting for "…anyway"; a failed box or NoMac action.
    var prompt: BoxActionPrompt?
    var actionError: String?
    /// Machine ids with a request in flight (their buttons are disabled).
    private(set) var busy: Set<String> = []

    @ObservationIgnored private let connections: ConnectionStore
    @ObservationIgnored private let source: (ServerConnection) -> MachinesSource
    @ObservationIgnored private let interval: Duration
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var loop: Task<Void, Never>?

    init(connections: ConnectionStore, interval: Duration = MachinesStore.interval, now: @escaping () -> Date = { Date() },
         source: ((ServerConnection) -> MachinesSource)? = nil) {
        self.connections = connections
        self.interval = interval
        self.now = now
        self.source = source ?? { connections.api(for: $0) }
    }

    /// Fixture rows for the off-screen render.
    init(connections: ConnectionStore, fixtureRows: [MachineServerRow], activeId: String) {
        self.connections = connections
        interval = Self.interval
        now = { Date() }
        source = { connections.api(for: $0) }
        rows = fixtureRows
        loaded = true
        self.activeId = activeId
    }

    var active: MachineServerRow? { rows.first { $0.id == activeId } }
    var activeList: MachineList? { active?.list }

    // MARK: Polling

    /// Starts polling (a first read now, then every `interval`). A second call while running does nothing.
    func start() {
        guard loop == nil else { return }
        polling = true
        loop = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh()
                try? await Task.sleep(for: self.interval)
            }
        }
    }

    /// Stops polling: the page went away.
    func stop() {
        loop?.cancel()
        loop = nil
        polling = false
    }

    /// Reads every server the Mac holds, concurrently, and rebuilds the rows in the connections' order.
    func refresh() async {
        let servers = connections.connections
        let source = self.source
        var results: [String: Result<(ServerInfo?, MachineList?), Error>] = [:]
        await withTaskGroup(of: (String, Result<(ServerInfo?, MachineList?), Error>).self) { group in
            for c in servers {
                let client = source(c)
                group.addTask { (c.id, await Self.read(client)) }
            }
            for await (id, r) in group { results[id] = r }
        }
        if Task.isCancelled { return }
        let stamp = now()
        rows = servers.map { Self.row(for: $0, result: results[$0.id], now: stamp) }
        loaded = true
    }

    /// `GET /server` and `GET /machines`. A server too old for `/machines` (404) still counts as reachable.
    nonisolated static func read(_ client: MachinesSource) async -> Result<(ServerInfo?, MachineList?), Error> {
        do {
            let info = try await client.serverInfo()
            do {
                return .success((info, try await client.machines()))
            } catch APIClient.APIError.http(let status, _) where status == 404 {
                return .success((info, nil))
            }
        } catch {
            return .failure(error)
        }
    }

    nonisolated static func row(for c: ServerConnection, result: Result<(ServerInfo?, MachineList?), Error>?, now: Date) -> MachineServerRow {
        var row = MachineServerRow(id: c.id, name: c.name, address: c.hostLabel, isRemote: c.isRemote, version: c.server?.version,
                                   pairedUntil: c.isRemote ? c.expiresAt : nil, expiry: c.expiry(now: now), needsRepair: c.wantsRepair)
        switch result {
        case .success(let (info, list))?:
            row.name = info?.name ?? c.name
            row.version = info?.version ?? row.version
            row.list = list
            if let me = list?.machines.first(where: { $0.kind == .server }) {
                row.load = me.server?.load.level
                row.agents = me.sessions.count
            }
        case .failure(let error)?:
            let unauthorized: Bool
            if case APIClient.APIError.http(401, _) = error { unauthorized = true } else { unauthorized = false }
            let problem = ConnectionProblem.classify(error, unauthorized: unauthorized, expiresAt: c.expiresAt, now: now)
            row.problem = problem
            row.reason = problem.title(c.name)
            if problem.needsRepair { row.needsRepair = true }
        case nil:
            row.reason = "Not read yet"
        }
        // A pairing the connection store already knows is dead says so even when the read hasn't failed yet.
        if c.needsRepair, row.reason == nil { row.reason = "Needs pairing again" }
        return row
    }

    // MARK: Actions

    /// Revokes a paired device on `serverId` (the active server), then re-reads. `machineId` is the list's `device:<id>`.
    func revoke(machineId: String, on serverId: String) async {
        guard let c = connections.connection(serverId), machineId.hasPrefix("device:") else { return }
        do {
            try await source(c).revokeDevice(String(machineId.dropFirst("device:".count)))
            revokeError = nil
        } catch {
            revokeError = error.localizedDescription
        }
        await refresh()
    }

    /// A fresh phone-scope pairing on `serverId` (`POST /lan/pairing`), for "Re-pair phones": its link names the server and
    /// carries its id, so a phone that holds the server updates that entry in place. Nil when the server answered none.
    func startPhonePairing(on serverId: String) async throws -> LanPairing? {
        guard let c = connections.connection(serverId) else { return nil }
        return try await connections.api(for: c).startLanPairing().pairing
    }

    /// Stop / resume / delete a box on `serverId`. A 409 about unpushed or unreadable work becomes `prompt` (nothing was
    /// changed); `force` is sent only after the user confirmed that.
    func boxAction(_ machine: Machine, _ action: MachineAction, force: Bool = false, on serverId: String) async {
        guard let c = connections.connection(serverId), machine.id.hasPrefix("box:") else { return }
        busy.insert(machine.id)
        defer { busy.remove(machine.id) }
        do {
            try await source(c).boxAction(String(machine.id.dropFirst("box:".count)), action, force: force)
            actionError = nil
            prompt = nil
        } catch APIClient.APIError.http(let status, let body) where status == 409 {
            let refusal = (try? JSONDecoder().decode(MachineActionRefusal.self, from: Data(body.utf8))) ?? MachineActionRefusal()
            if refusal.canForce {
                prompt = BoxActionPrompt(machineId: machine.id, name: machine.name, session: machine.box?.ownerSessionId, action: action,
                                         lost: refusal.lost, message: refusal.error)
            } else {
                actionError = refusal.error.isEmpty ? "The server refused that." : refusal.error
            }
        } catch {
            actionError = error.localizedDescription
        }
        await refresh()
    }

    /// `nomac stop` for the Mac the active server started.
    func stopNomac(on serverId: String) async {
        guard let c = connections.connection(serverId) else { return }
        busy.insert("nomac")
        defer { busy.remove("nomac") }
        do {
            try await source(c).stopNomac()
            actionError = nil
        } catch {
            actionError = error.localizedDescription
        }
        await refresh()
    }
}
