import Foundation

// The iPhone's Machines page probes every paired server on open (`GET /api/server`, then `GET /api/machines`) and turns
// each answer into one row. The sorting is pure and Foundation-only so the Mac's test target checks it
// (`ServerProbeTests`); mobile/project.yml compiles this file into the phone as-is.

/// What one server answered to the probe.
enum ServerProbeOutcome {
    /// `GET /api/server` answered; `list` is nil when `/api/machines` isn't there (a server older than the page: 404).
    case answered(ServerInfo?, MachineList?)
    /// The read failed. `unauthorized`: the server answered 401 to the token.
    case failed(Error, unauthorized: Bool)
}

/// One paired server on the phone's Machines page.
struct ServerProbeRow: Identifiable, Equatable, Sendable {
    var id: String
    var name: String
    /// `host:port`.
    var address: String
    /// ms since 1970: when this pairing's token runs out.
    var pairedUntil: Double?
    /// Within `PairExpiry.warnDays` of the end (or past it).
    var expiry: PairExpiry?
    /// Why it can't be used right now; nil when it answered.
    var problem: ConnectionProblem?
    var load: LoadLevel?
    var agents: Int?
    /// Its last `MachineList`: the sections below read the active server's.
    var list: MachineList?

    var isReachable: Bool { problem == nil }

    /// Needs a new code (expired, revoked, certificate changed), as opposed to a new address.
    var needsRepair: Bool { problem?.needsRepair ?? false }
}

enum ServerProbe {
    /// The row for one server. `expiresAt`: the pairing's, ms since 1970.
    static func row(id: String, name: String, address: String, expiresAt: Double?, outcome: ServerProbeOutcome?, now: Date = Date()) -> ServerProbeRow {
        var row = ServerProbeRow(id: id, name: name, address: address, pairedUntil: expiresAt, expiry: PairExpiry.of(expiresAt, now: now))
        switch outcome {
        case .answered(let info, let list)?:
            row.name = info?.name ?? name
            row.list = list
            if let me = list?.machines.first(where: { $0.kind == .server }) {
                row.load = me.server?.load.level
                row.agents = me.sessions.count
            }
        case .failed(let error, let unauthorized)?:
            row.problem = ConnectionProblem.classify(error, unauthorized: unauthorized, expiresAt: expiresAt, now: now)
        case nil:
            break
        }
        return row
    }

    /// "host:port" (just the host without a port).
    static func address(of url: URL) -> String {
        guard let host = url.host else { return url.absoluteString }
        return url.port.map { "\(host):\($0)" } ?? host
    }
}
