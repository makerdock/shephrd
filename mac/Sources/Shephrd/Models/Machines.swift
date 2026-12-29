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
    /// The server's verdict by its own clock (unused for 90 days); nil from an older server, which falls back to `expiresAt`.
    var lapsed: Bool?
}

struct MachineBoxInfo: Codable, Hashable, Sendable {
    /// `creating`, `running`, `paused`, `stopped`, `unknown`.
    var state: String = "unknown"
    var ownerSessionId: String?
    /// No live Session or Worker owns it.
    var orphan: Bool = false
    var worker: Bool = false
    /// The Workspace the box was made for, so an orphan still says where it came from.
    var workspaceName: String?
}

/// Who uses a box or a NoMac Mac, in words (`MachineOwner`). A Worker's row names its parent Session.
struct MachineOwner: Codable, Hashable, Sendable {
    enum Role: String, LenientEnum {
        case session, worker, unknown
        static let unknownCase = Role.unknown
    }

    /// The Session's Orchestrator id (a Worker's parent Session): what "Open Session" opens.
    var sessionId: String = ""
    var workspaceName: String?
    var sessionTitle: String?
    var branch: String?
    var role: Role = .session
    /// What the Session's boxes (and its Workers') cost today, estimated.
    var sessionTodayUsd: Double?

    enum CodingKeys: String, CodingKey { case sessionId, workspaceName, sessionTitle, branch, role, sessionTodayUsd }

    init(sessionId: String = "", workspaceName: String? = nil, sessionTitle: String? = nil, branch: String? = nil, role: Role = .session, sessionTodayUsd: Double? = nil) {
        self.sessionId = sessionId
        self.workspaceName = workspaceName
        self.sessionTitle = sessionTitle
        self.branch = branch
        self.role = role
        self.sessionTodayUsd = sessionTodayUsd
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = (try? c.decodeIfPresent(String.self, forKey: .sessionId)) ?? ""
        workspaceName = try? c.decodeIfPresent(String.self, forKey: .workspaceName)
        sessionTitle = try? c.decodeIfPresent(String.self, forKey: .sessionTitle)
        branch = try? c.decodeIfPresent(String.self, forKey: .branch)
        role = (try? c.decodeIfPresent(Role.self, forKey: .role)) ?? .session
        sessionTodayUsd = try? c.decodeIfPresent(Double.self, forKey: .sessionTodayUsd)
    }

    /// "shephrd · Chat bubbles show image thumbnails, not paths": the line the page leads with.
    var headline: String {
        let title = (sessionTitle?.isEmpty == false ? sessionTitle : nil) ?? sessionId
        guard let ws = workspaceName, !ws.isEmpty else { return title }
        return "\(ws) · \(title)"
    }

    /// "Session box · feat/x · $0.12 today", or "Worker box (of this Session) · …".
    func caption(kind: String = "box") -> String {
        var bits = [role == .worker ? "Worker \(kind), under this Session" : "Session \(kind)"]
        if let branch, !branch.isEmpty { bits.append(branch) }
        if let usd = sessionTodayUsd { bits.append("Session $" + String(format: "%.2f", usd) + " today") }
        return bits.joined(separator: " · ")
    }
}

/// One running NoMac Mac or job (`NomacMacInfo`).
struct MachineNomacMac: Codable, Hashable, Sendable {
    var id: String = ""
    var state: String = ""
    var job: Bool = false
    var startedAt: Double?
    var costUsd: Double?
    var idleStopsAt: Double?
    var stopsAt: Double?
    /// `recorded` (the owner is known) or `unknown`.
    var attribution: String = "unknown"

    enum CodingKeys: String, CodingKey { case id, state, job, startedAt, costUsd, idleStopsAt, stopsAt, attribution }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? ""
        job = (try? c.decodeIfPresent(Bool.self, forKey: .job)) ?? false
        startedAt = try? c.decodeIfPresent(Double.self, forKey: .startedAt)
        costUsd = try? c.decodeIfPresent(Double.self, forKey: .costUsd)
        idleStopsAt = try? c.decodeIfPresent(Double.self, forKey: .idleStopsAt)
        stopsAt = try? c.decodeIfPresent(Double.self, forKey: .stopsAt)
        attribution = (try? c.decodeIfPresent(String.self, forKey: .attribution)) ?? "unknown"
    }

    /// "started 10:02 · $0.45 so far · stops by 10:17": what the row says about the Mac itself.
    func detail(now: Date) -> String {
        func clock(_ ms: Double) -> String { Date(timeIntervalSince1970: ms / 1000).formatted(.dateTime.hour().minute()) }
        var bits = [job ? "job" : "Mac"]
        if let startedAt { bits.append("started \(clock(startedAt))") }
        if let costUsd { bits.append("$" + String(format: "%.2f", costUsd) + " so far") }
        if let stops = stopsAt ?? idleStopsAt { bits.append("stops by \(clock(stops))") }
        return bits.joined(separator: " · ")
    }
}

struct MachineNomacInfo: Codable, Hashable, Sendable {
    var running: Bool = false
    var creditUsd: Double?
    /// NoMac's daily spend cap and the credit used today (UTC, estimated).
    var capUsd: Double?
    var spentTodayUsd: Double?
    /// The running Mac was started from another folder: listed, never stopped by Shephrd.
    var elsewhere: Bool = false
    /// Set on a per-Mac row (`nomac:<id>`), nil on the account row.
    var mac: MachineNomacMac?

    enum CodingKeys: String, CodingKey { case running, creditUsd, capUsd, spentTodayUsd, elsewhere, mac }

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
        mac = try? c.decodeIfPresent(MachineNomacMac.self, forKey: .mac)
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

/// `MachineCaps` (packages/shared/src/machines.ts): what a machine can do. Read-only; placement phase 0.
struct MachineCaps: Codable, Hashable, Sendable {
    struct Clis: Codable, Hashable, Sendable {
        var gh: String = "absent"
        var railway: String = "absent"
        var vercel: String = "absent"

        /// The CLIs logged in on this machine, in a fixed order.
        var loggedIn: [String] {
            [("gh", gh), ("railway", railway), ("vercel", vercel)].filter { $0.1 == "logged-in" }.map(\.0)
        }
    }

    /// `macos`, `linux`, `ios`, `unknown`.
    var os: String = "unknown"
    var arch: String?
    var tags: [String] = []
    /// A Session's agent can run here: false for NoMac (a build target) and a phone.
    var agentHost: Bool = false
    var xcode: Bool = false
    var simulator: Bool = false
    var clis: Clis = Clis()
    var nomacAccess: Bool = false
    var gpu: Bool = false
    var diskFreeGb: Double?
    /// `own`, `provider`, `ephemeral`.
    var trust: String = "own"

    enum CodingKeys: String, CodingKey { case os, arch, tags, agentHost, xcode, simulator, clis, nomacAccess, gpu, diskFreeGb, trust }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        os = (try? c.decodeIfPresent(String.self, forKey: .os)) ?? "unknown"
        arch = try? c.decodeIfPresent(String.self, forKey: .arch)
        tags = (try? c.decodeIfPresent([String].self, forKey: .tags)) ?? []
        agentHost = (try? c.decodeIfPresent(Bool.self, forKey: .agentHost)) ?? false
        xcode = (try? c.decodeIfPresent(Bool.self, forKey: .xcode)) ?? false
        simulator = (try? c.decodeIfPresent(Bool.self, forKey: .simulator)) ?? false
        clis = (try? c.decodeIfPresent(Clis.self, forKey: .clis)) ?? Clis()
        nomacAccess = (try? c.decodeIfPresent(Bool.self, forKey: .nomacAccess)) ?? false
        gpu = (try? c.decodeIfPresent(Bool.self, forKey: .gpu)) ?? false
        diskFreeGb = try? c.decodeIfPresent(Double.self, forKey: .diskFreeGb)
        trust = (try? c.decodeIfPresent(String.self, forKey: .trust)) ?? "own"
    }
}

struct MachineCapacity: Codable, Hashable, Sendable {
    var slots: Int?
    var used: Int?
    /// `ok`, `busy`, `overloaded`.
    var load: String = "ok"
    var usdPerHour: Double?
    var dailyBudgetLeftUsd: Double?

    enum CodingKeys: String, CodingKey { case slots, used, load, usdPerHour, dailyBudgetLeftUsd }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        slots = try? c.decodeIfPresent(Int.self, forKey: .slots)
        used = try? c.decodeIfPresent(Int.self, forKey: .used)
        load = (try? c.decodeIfPresent(String.self, forKey: .load)) ?? "ok"
        usdPerHour = try? c.decodeIfPresent(Double.self, forKey: .usdPerHour)
        dailyBudgetLeftUsd = try? c.decodeIfPresent(Double.self, forKey: .dailyBudgetLeftUsd)
    }
}

struct MachineHealth: Codable, Hashable, Sendable {
    var reachable: Bool = true
    /// Epoch ms; nil when unknown.
    var lastSeen: Double?
    /// `local`, `instabox`, `nomac`, `lan`.
    var protocolName: String = "local"

    enum CodingKeys: String, CodingKey { case reachable, lastSeen, protocolName = "protocol" }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reachable = (try? c.decodeIfPresent(Bool.self, forKey: .reachable)) ?? true
        lastSeen = try? c.decodeIfPresent(Double.self, forKey: .lastSeen)
        protocolName = (try? c.decodeIfPresent(String.self, forKey: .protocolName)) ?? "local"
    }
}

extension Machine {
    /// The small chips for a row: "macOS arm64", "Xcode", "Simulator", "NoMac", logins, "slots 2/3", load when not ok, "$0.05/h".
    var capChips: [String] {
        guard let caps else { return [] }
        var chips: [String] = []
        let os = ["macos": "macOS", "linux": "Linux", "ios": "iOS"][caps.os]
        if let os { chips.append([os, caps.arch].compactMap { $0 }.joined(separator: " ")) }
        if caps.xcode { chips.append("Xcode") }
        if caps.simulator { chips.append("Simulator") }
        if caps.nomacAccess { chips.append("NoMac") }
        chips.append(contentsOf: caps.clis.loggedIn)
        if caps.gpu { chips.append("GPU") }
        if let cap = capacity {
            if let slots = cap.slots { chips.append("slots \(cap.used ?? 0)/\(slots)") }
            if cap.load != "ok" { chips.append(cap.load) }
            if let usd = cap.usdPerHour { chips.append("$" + String(format: "%.2f", usd) + "/h") }
        }
        return chips
    }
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
    /// Who uses it (boxes, and NoMac Macs whose starter was recorded).
    var owner: MachineOwner?
    var server: MachineServerInfo?
    var device: MachineDeviceInfo?
    var box: MachineBoxInfo?
    var nomac: MachineNomacInfo?
    var caps: MachineCaps?
    var capacity: MachineCapacity?
    var health: MachineHealth?

    enum CodingKeys: String, CodingKey {
        case id, kind, name, status, detail, cost, sessions, actions, owner, server, device, box, nomac, caps, capacity, health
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
        owner = try? c.decodeIfPresent(MachineOwner.self, forKey: .owner)
        server = try? c.decodeIfPresent(MachineServerInfo.self, forKey: .server)
        device = try? c.decodeIfPresent(MachineDeviceInfo.self, forKey: .device)
        box = try? c.decodeIfPresent(MachineBoxInfo.self, forKey: .box)
        nomac = try? c.decodeIfPresent(MachineNomacInfo.self, forKey: .nomac)
        caps = try? c.decodeIfPresent(MachineCaps.self, forKey: .caps)
        capacity = try? c.decodeIfPresent(MachineCapacity.self, forKey: .capacity)
        health = try? c.decodeIfPresent(MachineHealth.self, forKey: .health)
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
