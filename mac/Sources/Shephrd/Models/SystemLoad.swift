import Foundation

// The load guard's reading (server/src/system/, docs/API.md "Load guard"): mirrors `SystemLoad` in
// packages/shared/src/system.ts. `GET /api/system/load` and the SSE `load` event carry it. Foundation only, so the
// iPhone can compile this file too. Every field decodes leniently: an older or newer server never fails the event.

enum LoadLevel: String, LenientEnum {
    case ok, busy, overloaded, unknown
    static let unknownCase = LoadLevel.unknown
}

enum ThermalLevel: String, LenientEnum {
    case nominal, fair, serious, critical, unknown
    static let unknownCase = ThermalLevel.unknown

    /// `ProcessInfo.thermalState` as the server names it (`POST /api/system/thermal`).
    init(_ state: ProcessInfo.ThermalState) {
        switch state {
        case .nominal: self = .nominal
        case .fair: self = .fair
        case .serious: self = .serious
        case .critical: self = .critical
        @unknown default: self = .unknown
        }
    }
}

struct SystemLoad: Codable, Hashable, Sendable {
    struct CPU: Codable, Hashable, Sendable {
        var load1: Double = 0
        var load5: Double = 0
        var cores: Int = 0
        var perCore: Double = 0
    }

    struct Thermal: Codable, Hashable, Sendable {
        var state: ThermalLevel?
        /// `app` (relayed by this app) or `pmset`.
        var source: String?
        var speedLimit: Int?
    }

    struct Disk: Codable, Hashable, Sendable {
        var path: String = ""
        var freeBytes: Double = 0
        var totalBytes: Double = 0
    }

    struct Simulators: Codable, Hashable, Sendable {
        var booted: Int = 0
        var lockHeld: Bool = false
        var lockOwner: String?
    }

    var level: LoadLevel
    var reasons: [String] = []
    var at: Double = 0
    var since: Double = 0
    var cpu: CPU = CPU()
    /// `normal`, `warn`, `critical`, or nil when unread.
    var memory: String?
    var thermal: Thermal = Thermal()
    var disk: Disk = Disk()
    var panes: [PaneLoad] = []
    var simulators: Simulators = Simulators()
    var paused: [String] = []
    var manualPause: Bool = false
    var queue: [QueuedSpawn] = []
    /// The hard local-agent limit, its running agents and its queue (`LocalSlots`); empty with an older server.
    var slots: LocalSlots = LocalSlots()
    var warnings: [String] = []
    /// Heavy work no live agent pane owns (each also has a `system:orphan:<pgid>` card with Stop).
    var orphans: [OrphanProcess] = []

    enum CodingKeys: String, CodingKey {
        case level, reasons, at, since, cpu, memory, thermal, disk, panes, simulators, paused, manualPause, queue, slots, warnings, orphans
    }

    init(level: LoadLevel) { self.level = level }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        level = try c.decodeIfPresent(LoadLevel.self, forKey: .level) ?? .unknown
        reasons = (try? c.decodeIfPresent(DefaultEmpty<String>.self, forKey: .reasons))?.wrappedValue ?? []
        at = try c.decodeIfPresent(Double.self, forKey: .at) ?? 0
        since = try c.decodeIfPresent(Double.self, forKey: .since) ?? 0
        cpu = (try? c.decodeIfPresent(CPU.self, forKey: .cpu)) ?? CPU()
        memory = try? c.decodeIfPresent(String.self, forKey: .memory)
        thermal = (try? c.decodeIfPresent(Thermal.self, forKey: .thermal)) ?? Thermal()
        disk = (try? c.decodeIfPresent(Disk.self, forKey: .disk)) ?? Disk()
        panes = (try? c.decodeIfPresent(DefaultEmpty<PaneLoad>.self, forKey: .panes))?.wrappedValue ?? []
        simulators = (try? c.decodeIfPresent(Simulators.self, forKey: .simulators)) ?? Simulators()
        paused = (try? c.decodeIfPresent(DefaultEmpty<String>.self, forKey: .paused))?.wrappedValue ?? []
        manualPause = try c.decodeIfPresent(Bool.self, forKey: .manualPause) ?? false
        queue = (try? c.decodeIfPresent(DefaultEmpty<QueuedSpawn>.self, forKey: .queue))?.wrappedValue ?? []
        slots = (try? c.decodeIfPresent(LocalSlots.self, forKey: .slots)) ?? LocalSlots()
        warnings = (try? c.decodeIfPresent(DefaultEmpty<String>.self, forKey: .warnings))?.wrappedValue ?? []
        orphans = (try? c.decodeIfPresent(DefaultEmpty<OrphanProcess>.self, forKey: .orphans))?.wrappedValue ?? []
    }

    /// "4.0×" — the 1-minute load per core.
    var cpuLabel: String { String(format: "%.1f×", cpu.perCore) }
    /// "2.3 GB" free.
    var diskLabel: String { Self.gigabytes(disk.freeBytes) }
    /// "OK", "Fair", "Serious", "Critical", or "—" when unread.
    var thermalLabel: String {
        switch thermal.state {
        case .nominal: "OK"
        case .fair: "Fair"
        case .serious: "Serious"
        case .critical: "Critical"
        case .unknown, nil: "—"
        }
    }

    static func gigabytes(_ bytes: Double) -> String { String(format: "%.1f GB", bytes / 1_073_741_824) }
}

/// Heavy processes (builds, tests, simulators) of one agent pane.
struct PaneLoad: Codable, Hashable, Sendable, Identifiable {
    var paneId: String?
    var agent: String?
    var cpu: Double = 0
    var rssBytes: Double = 0
    var processes: [String: Int] = [:]

    var id: String { paneId ?? "unowned" }
    /// "swift-frontend ×2, node --test".
    var processSummary: String {
        processes.sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }
            .map { $0.value > 1 ? "\($0.key) ×\($0.value)" : $0.key }
            .joined(separator: ", ")
    }
}

/// Orphaned heavy work (server system/orphans.ts): a process group of builds or test runs whose agent pane is gone,
/// or that has no pane and launchd as its parent, running for a long time. Only the card's Stop ever signals it.
struct OrphanProcess: Codable, Hashable, Sendable, Identifiable {
    var pgid: Int
    var pid: Int = 0
    var ppid: Int = 0
    /// `node --test`, `swift-frontend`, `xcodebuild`…
    var label: String = ""
    /// The top process's command line (no environment).
    var command: String = ""
    var cwd: String?
    var elapsedSec: Double = 0
    /// Its `ps lstart`; the server checks it again before Stop so a reused pid is never signalled.
    var startedAt: String?
    var cpu: Double = 0
    var rssBytes: Double = 0
    var processes: Int = 0
    var paneId: String?
    /// `pane-gone` or `launchd`.
    var why: String = ""

    var id: Int { pgid }

    enum CodingKeys: String, CodingKey {
        case pgid, pid, ppid, label, command, cwd, elapsedSec, startedAt, cpu, rssBytes, processes, paneId, why
    }

    init(pgid: Int, pid: Int, label: String, command: String, cwd: String?, elapsedSec: Double, cpu: Double, processes: Int, paneId: String?, why: String) {
        self.pgid = pgid
        self.pid = pid
        self.ppid = 1
        self.label = label
        self.command = command
        self.cwd = cwd
        self.elapsedSec = elapsedSec
        self.cpu = cpu
        self.processes = processes
        self.paneId = paneId
        self.why = why
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        pgid = try c.decode(Int.self, forKey: .pgid)
        pid = (try? c.decodeIfPresent(Int.self, forKey: .pid)) ?? 0
        ppid = (try? c.decodeIfPresent(Int.self, forKey: .ppid)) ?? 0
        label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? ""
        command = (try? c.decodeIfPresent(String.self, forKey: .command)) ?? ""
        cwd = try? c.decodeIfPresent(String.self, forKey: .cwd)
        elapsedSec = (try? c.decodeIfPresent(Double.self, forKey: .elapsedSec)) ?? 0
        startedAt = try? c.decodeIfPresent(String.self, forKey: .startedAt)
        cpu = (try? c.decodeIfPresent(Double.self, forKey: .cpu)) ?? 0
        rssBytes = (try? c.decodeIfPresent(Double.self, forKey: .rssBytes)) ?? 0
        processes = (try? c.decodeIfPresent(Int.self, forKey: .processes)) ?? 0
        paneId = try? c.decodeIfPresent(String.self, forKey: .paneId)
        why = (try? c.decodeIfPresent(String.self, forKey: .why)) ?? ""
    }
}

/// `POST /api/system/orphans/stop {pgid}` (200 when signalled, 409 with `error` when refused).
struct OrphanStopResult: Codable, Sendable {
    var ok: Bool
    var pgid: Int
    /// `group` (SIGTERM to the process group) or `process` (only the top pid).
    var signalled: String?
    var error: String?
}

/// A Session or Project launch the guard is holding back.
struct QueuedSpawn: Codable, Hashable, Sendable, Identifiable {
    var id: String
    /// `session`, `project` or `worker`.
    var kind: String
    var label: String
    var workspaceId: String?
    var queuedAt: Double = 0
}

/// `POST /api/system/load/pause-all` and `/resume-all`.
struct LoadActionResult: Codable, Sendable {
    @DefaultEmpty var sent: [String] = []
    var load: SystemLoad
}

/// A local agent holding a slot: Shephrd started it (`shephrd`) or herdr shows it (`seen`).
struct SlotAgent: Codable, Hashable, Sendable, Identifiable {
    var paneId: String
    var name: String = ""
    var workspaceId: String = ""
    var source: String = "seen"
    /// herdr's agent status; `counted` false means it no longer holds a slot (`released` says why). The pane stays open.
    var status: String? = nil
    var counted: Bool? = nil
    var released: String? = nil
    var ideas: Bool? = nil
    var id: String { paneId }

    /// Every key but `paneId` may be absent (an older server sends only the first four), so a missing one never drops the reading.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        paneId = try c.decode(String.self, forKey: .paneId)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        workspaceId = try c.decodeIfPresent(String.self, forKey: .workspaceId) ?? ""
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? "seen"
        status = try c.decodeIfPresent(String.self, forKey: .status)
        counted = try c.decodeIfPresent(Bool.self, forKey: .counted)
        released = try c.decodeIfPresent(String.self, forKey: .released)
        ideas = try c.decodeIfPresent(Bool.self, forKey: .ideas)
    }
}

/// Why a queued launch is pinned to this machine (`SlotQueueItem.localOnly`).
struct LocalOnly: Codable, Hashable, Sendable {
    var code: String = ""
    var reason: String = ""

    init(code: String = "", reason: String = "") { self.code = code; self.reason = reason }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        code = try c.decodeIfPresent(String.self, forKey: .code) ?? ""
        reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
    }
}

/// A local launch waiting for a slot (`SlotQueueItem`).
struct SlotQueueItem: Codable, Hashable, Sendable, Identifiable {
    var id: String
    /// `session`, `project` or `worker`.
    var kind: String
    var label: String
    var workspaceId: String?
    var queuedAt: Double = 0
    var position: Int = 0
    var reason: String = ""
    var canMoveToCloud: Bool = false
    var explicitLocal: Bool = false
    /// Pinned to this machine on purpose: the fixed code and its reason (`localOnly` is absent otherwise).
    var localOnly: LocalOnly? = nil
    /// A pinned item can still go to a box with an explicit, confirmed override.
    var canOverrideToCloud: Bool? = nil
    /// A move to the cloud is running for it (`moving` is absent otherwise).
    var moving: Bool? = nil

    init(id: String, kind: String, label: String, workspaceId: String? = nil) {
        self.id = id; self.kind = kind; self.label = label; self.workspaceId = workspaceId
    }

    /// The server always sends the first group; the rest default so a newer or older server never drops the queue.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "session"
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        workspaceId = try c.decodeIfPresent(String.self, forKey: .workspaceId)
        queuedAt = try c.decodeIfPresent(Double.self, forKey: .queuedAt) ?? 0
        position = try c.decodeIfPresent(Int.self, forKey: .position) ?? 0
        reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
        canMoveToCloud = try c.decodeIfPresent(Bool.self, forKey: .canMoveToCloud) ?? false
        explicitLocal = try c.decodeIfPresent(Bool.self, forKey: .explicitLocal) ?? false
        localOnly = try c.decodeIfPresent(LocalOnly.self, forKey: .localOnly)
        canOverrideToCloud = try c.decodeIfPresent(Bool.self, forKey: .canOverrideToCloud)
        moving = try c.decodeIfPresent(Bool.self, forKey: .moving)
    }
}

/// The hard local-agent limit (Settings → "Local agents at once"): `GET /api/system/slots`, also `SystemLoad.slots`.
struct LocalSlots: Codable, Hashable, Sendable {
    var limit: Int = 0
    var defaultLimit: Int = 0
    var custom: Bool = false
    var used: Int = 0
    var agents: [SlotAgent] = []
    var queue: [SlotQueueItem] = []

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        limit = try c.decodeIfPresent(Int.self, forKey: .limit) ?? 0
        defaultLimit = try c.decodeIfPresent(Int.self, forKey: .defaultLimit) ?? 0
        custom = try c.decodeIfPresent(Bool.self, forKey: .custom) ?? false
        used = try c.decodeIfPresent(Int.self, forKey: .used) ?? 0
        agents = (try? c.decodeIfPresent(DefaultEmpty<SlotAgent>.self, forKey: .agents))?.wrappedValue ?? []
        queue = (try? c.decodeIfPresent(DefaultEmpty<SlotQueueItem>.self, forKey: .queue))?.wrappedValue ?? []
    }

    /// "2 of 3 local agents", or "" when the server has no limit (older server).
    var label: String { limit > 0 ? "\(used) of \(limit) local agents" : "" }
    var isFull: Bool { limit > 0 && used >= limit }
}

/// `POST /api/system/slots/cancel` and `/move-to-cloud`.
struct SlotActionResult: Codable, Sendable {
    var ok: Bool = false
    var error: String?
    /// `move-to-cloud`: claimed, running in the background; the outcome arrives as a `[report]`.
    var accepted: Bool?
    var id: String?
    var slots: LocalSlots = LocalSlots()

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        error = try c.decodeIfPresent(String.self, forKey: .error)
        accepted = try c.decodeIfPresent(Bool.self, forKey: .accepted)
        id = try c.decodeIfPresent(String.self, forKey: .id)
        slots = (try? c.decodeIfPresent(LocalSlots.self, forKey: .slots)) ?? LocalSlots()
    }
}
