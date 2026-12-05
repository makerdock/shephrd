import Foundation

// The Machines page's list (`GET /api/machines`, server/src/machines/, docs/API.md "Machines"): mirrors `MachineList`
// in packages/shared/src/machines.ts. Foundation only, so the iPhone can compile this file too. Every field decodes
// leniently: an unknown kind, status or action from a newer server reads as `.unknown`, and a bad machine is skipped
// rather than failing the list.

enum MachineKind: String, LenientEnum {
    case server, device, box, nomac, ssh, unknown
    static let unknownCase = MachineKind.unknown
}

enum MachineStatus: String, LenientEnum {
    case ok, busy, overloaded, paused, needsRepair = "needs-repair", unreachable, unknown
    static let unknownCase = MachineStatus.unknown
}

/// Only actions whose route exists: `revoke` is `POST /api/lan/devices/:id/revoke` on a device; `stop` / `resume` /
/// `delete` are the box routes (`/api/machines/boxes/:id/…`, full scope only) and `stop` on the NoMac row is
/// `POST /api/machines/nomac/stop`.
enum MachineAction: String, LenientEnum {
    case revoke, stop, resume, delete, unknown
    static let unknownCase = MachineAction.unknown
}

/// USD; always an estimate (Instabox reports spend per account per UTC day).
struct MachineCost: Codable, Hashable, Sendable {
    var spentUsd: Double?
    var perHourUsd: Double?
    var capUsd: Double?
    var estimated: Bool = true
}

struct MachineServerInfo: Codable, Hashable, Sendable {
    struct Load: Codable, Hashable, Sendable {
        var level: LoadLevel = .unknown
        var perCore: Double = 0
        var cores: Int = 0
        var manualPause: Bool = false
    }

    struct Disk: Codable, Hashable, Sendable {
        var freeBytes: Double = 0
        var totalBytes: Double = 0
    }

    var herdrConnected: Bool = false
    var load: Load = Load()
    var disk: Disk = Disk()
    /// `normal`, `warn`, `critical`, or nil when unread.
    var memory: String?
}

struct MachineDeviceInfo: Codable, Hashable, Sendable {
    /// `phone` or `full` (a Mac driving this server).
    var scope: String = "phone"
    var lastSeenAt: Double?
    var expiresAt: Double = 0
}

struct MachineBoxInfo: Codable, Hashable, Sendable {
    /// `creating`, `running`, `paused`, `stopped`, `unknown`.
    var state: String = "unknown"
    var ownerSessionId: String?
    /// No live Session or Worker owns it.
    var orphan: Bool = false
    var worker: Bool = false
}

struct MachineNomacInfo: Codable, Hashable, Sendable {
    var running: Bool = false
    var creditUsd: Double?
    /// NoMac's daily spend cap and the credit used today (UTC, estimated).
    var capUsd: Double?
    var spentTodayUsd: Double?
    /// The running Mac was started from another folder: listed, never stopped by Shephrd.
    var elsewhere: Bool = false

    enum CodingKeys: String, CodingKey { case running, creditUsd, capUsd, spentTodayUsd, elsewhere }

    init() {}
    init(running: Bool = false, creditUsd: Double? = nil, capUsd: Double? = nil, spentTodayUsd: Double? = nil, elsewhere: Bool = false) {
        self.running = running
        self.creditUsd = creditUsd
        self.capUsd = capUsd
        self.spentTodayUsd = spentTodayUsd
        self.elsewhere = elsewhere
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        running = (try? c.decodeIfPresent(Bool.self, forKey: .running)) ?? false
        creditUsd = try? c.decodeIfPresent(Double.self, forKey: .creditUsd)
        capUsd = try? c.decodeIfPresent(Double.self, forKey: .capUsd)
        spentTodayUsd = try? c.decodeIfPresent(Double.self, forKey: .spentTodayUsd)
        elsewhere = (try? c.decodeIfPresent(Bool.self, forKey: .elsewhere)) ?? false
    }
}

/// `MachineActionRefusal` (packages/shared/src/machines.ts): a box stop / delete the server refused. `reason` `unpushed`
/// or `unreadable` means work would be lost: the page asks again and sends `force: true` if the user confirms.
struct MachineActionRefusal: Codable, Hashable, Sendable {
    var error: String = ""
    var reason: String = "failed"
    var lost: [String] = []

    enum CodingKeys: String, CodingKey { case error, reason, lost }

    init(error: String = "", reason: String = "failed", lost: [String] = []) {
        self.error = error
        self.reason = reason
        self.lost = lost
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        error = (try? c.decodeIfPresent(String.self, forKey: .error)) ?? ""
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? "failed"
        lost = (try? c.decodeIfPresent([String].self, forKey: .lost)) ?? []
    }

    /// Work would be lost (the user can still go ahead).
    var canForce: Bool { reason == "unpushed" || reason == "unreadable" }
}

/// Body of a box stop / delete.
struct MachineActionRequest: Codable, Hashable, Sendable {
    var force: Bool = false
}

struct Machine: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var kind: MachineKind
    var name: String
    var status: MachineStatus
    var detail: String = ""
    var cost: MachineCost?
    /// Orchestrator ids of the Sessions running there.
    var sessions: [String] = []
    var actions: [MachineAction] = []
    var server: MachineServerInfo?
    var device: MachineDeviceInfo?
    var box: MachineBoxInfo?
    var nomac: MachineNomacInfo?

    enum CodingKeys: String, CodingKey {
        case id, kind, name, status, detail, cost, sessions, actions, server, device, box, nomac
    }

    init(id: String, kind: MachineKind, name: String, status: MachineStatus, detail: String = "") {
        self.id = id
        self.kind = kind
        self.name = name
        self.status = status
        self.detail = detail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decodeIfPresent(MachineKind.self, forKey: .kind) ?? .unknown
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id
        status = try c.decodeIfPresent(MachineStatus.self, forKey: .status) ?? .unknown
        detail = (try? c.decodeIfPresent(String.self, forKey: .detail)) ?? ""
        cost = try? c.decodeIfPresent(MachineCost.self, forKey: .cost)
        sessions = (try? c.decodeIfPresent(DefaultEmpty<String>.self, forKey: .sessions))?.wrappedValue ?? []
        actions = (try? c.decodeIfPresent(DefaultEmpty<MachineAction>.self, forKey: .actions))?.wrappedValue ?? []
        server = try? c.decodeIfPresent(MachineServerInfo.self, forKey: .server)
        device = try? c.decodeIfPresent(MachineDeviceInfo.self, forKey: .device)
        box = try? c.decodeIfPresent(MachineBoxInfo.self, forKey: .box)
        nomac = try? c.decodeIfPresent(MachineNomacInfo.self, forKey: .nomac)
    }
}

struct MachineList: Codable, Hashable, Sendable {
    /// Cloud spend today (UTC day), estimated. The cap applies to the whole Instabox account.
    struct Spend: Codable, Hashable, Sendable {
        var instaboxAccountTodayUsd: Double?
        var shephrdBoxesTodayUsd: Double?
        var capUsd: Double?
    }

    var serverId: String = ""
    var serverName: String = ""
    var generatedAt: Double = 0
    var machines: [Machine] = []
    var spend: Spend?
    /// One line per source the server couldn't read.
    var notes: [String] = []

    enum CodingKeys: String, CodingKey {
        case serverId, serverName, generatedAt, machines, spend, notes
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        serverId = try c.decodeIfPresent(String.self, forKey: .serverId) ?? ""
        serverName = try c.decodeIfPresent(String.self, forKey: .serverName) ?? ""
        generatedAt = try c.decodeIfPresent(Double.self, forKey: .generatedAt) ?? 0
        machines = (try? c.decodeIfPresent(DefaultEmpty<Machine>.self, forKey: .machines))?.wrappedValue ?? []
        spend = try? c.decodeIfPresent(Spend.self, forKey: .spend)
        notes = (try? c.decodeIfPresent(DefaultEmpty<String>.self, forKey: .notes))?.wrappedValue ?? []
    }
}
