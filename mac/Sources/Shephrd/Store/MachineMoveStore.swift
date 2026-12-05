import Foundation
import Observation

// The Move tab's state, for the life of the app: a transfer outlives the Settings window. One move (one source, one
// destination) at a time, one project at a time. What survives a quit is one small record of ids; the servers hold the rest.

/// One project of a move.
struct MoveProject: Identifiable, Equatable, Sendable {
    var workspaceId: String
    var name: String
    var export: MigrationExport?
    var job: MigrationJob?
    var phase: MovePhase = .review
    var sent: Int64 = 0
    var total: Int64 = 0
    /// From the inventory, then from the manifest once it was read.
    var exclusions: [MigrationExclusion] = []
    /// When the source last said the scan is current.
    var checkedAt: Double?
    /// A request about this project failed without changing where it is.
    var notice: String?
    /// The next run tells the job to retry first.
    var retryFirst = false

    var id: String { workspaceId }
    var isReady: Bool { phase == .review && export?.state == "ready" && export?.repo != nil && export?.estimate != nil && export?.manifestSha256 != nil }

    /// The source is at it, or is about to be (a scan that couldn't be asked for left its reason in `notice`).
    var isScanning: Bool { phase == .review && (export == nil ? notice == nil : export?.state == "scanning") }

    /// What is wrong with a scan that can't proceed, in one line; nil while scanning or when it is ready.
    var scanProblem: String? {
        switch export?.state {
        case "scanning", nil: return nil
        case "ready": return isReady || phase != .review ? nil : "The source's scan is incomplete. Scan it again."
        case "blocked": return "It can't move yet."
        default: return export?.error ?? "The scan didn't finish."
        }
    }
}

/// What the user can do about one project.
enum MoveAction: String, Hashable, Sendable {
    case scanAgain, review, retry, resume, pause, cancel, finish, assist

    var label: String {
        switch self {
        case .scanAgain: return "Scan again"
        case .review: return "Review"
        case .retry: return "Retry"
        case .resume: return "Resume"
        case .pause: return "Pause"
        case .cancel: return "Cancel"
        case .finish: return "Finish"
        case .assist: return "Ask an agent to help"
        }
    }

    /// In the order the buttons are drawn. A `done` job leaves only Finish; a moved or cancelled project leaves nothing.
    static func available(for p: MoveProject) -> [MoveAction] {
        if p.job?.state == "done" {
            switch p.phase {
            case .moved, .archiving, .queued, .cancelling, .unarchived(_, .changed): return []
            default: return [.finish]
            }
        }
        switch p.phase {
        case .moved, .archiving, .cancelling, .cancelled: return []
        case .unarchived(_, let hold): return hold == .changed ? [] : [.finish]
        case .review: return [.review, .cancel]
        case .queued, .preparing, .sending, .rechecking, .working: return [.pause, .cancel]
        case .paused: return [.resume, .cancel]
        case .changed: return [.scanAgain, .cancel]
        case .stopped(let problem):
            // An agent already on it: its own check decides the step.
            let helping = ["starting", "working", "checking"].contains(p.job?.assist?.state ?? "")
            // The server takes an agent only for these two steps.
            let canHelp = p.job?.state == "failed" && ["restore", "verify"].contains(p.job?.step ?? "")
            switch problem.code {
            case "disk": return [.resume, .cancel]
            case "conflict", "incompatible", "verify", "internal":
                return (helping ? [] : [.retry]) + (canHelp && !helping ? [.assist] : []) + [.cancel]
            default: return [.retry, .cancel]
            }
        }
    }

    /// Finish for the first time, Try again after that. Both ask the source with the same bytes.
    func label(for p: MoveProject) -> String {
        guard self == .finish else { return label }
        if case .unarchived(_, .notAsked) = p.phase { return label }
        return "Try again"
    }

    /// A project short of disk resumes once there is room for it.
    static func isEnabled(_ action: MoveAction, for p: MoveProject, storage: MigrationStorage?) -> Bool {
        guard action == .resume, case .stopped(let problem) = p.phase, problem.code == "disk" else { return true }
        guard let need = (p.job?.estimate ?? p.export?.estimate)?.requiredBytes, let free = (storage ?? p.job?.storage)?.freeBytes else { return true }
        return free >= need
    }
}

/// What a move leaves in user defaults: ids only. No token, no address, no path.
struct MoveRecord: Codable, Hashable, Sendable {
    struct Project: Codable, Hashable, Sendable { var workspaceId: String; var exportId: String? }
    static let key = "machineMove"

    /// `ServerConnection.id`s: pairing a server again keeps its id.
    var source: String
    var destination: String
    var servers: MoveIdentities
    var projects: [Project]
}

@Observable
@MainActor
final class MachineMoveStore {
    static let shared = MachineMoveStore()

    enum Stage: Int, CaseIterable, Sendable { case machines, select, review, progress }

    var stage = Stage.machines
    var sourceId: String?
    var destinationId: String?
    var selection = MoveSelection()
    /// Two connections that turned out to be one machine: Continue stays off until a side changes.
    private(set) var sameMachine: Set<String>?
    private(set) var storage: MigrationStorage?
    private(set) var projects: [MoveProject] = []
    /// Reading the two machines, or asking for scans.
    private(set) var busy = false
    var error: String?
    /// A move from before this launch, with nothing written since.
    private(set) var restored = false

    @ObservationIgnored private(set) var connections: ConnectionStore?
    @ObservationIgnored private(set) var demo = false
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let client: (@MainActor (ServerConnection) -> APIClient)?
    @ObservationIgnored private let timing: MoveTiming
    @ObservationIgnored private let scratch: URL
    @ObservationIgnored private var clients: [String: (connection: ServerConnection, api: APIClient)] = [:]
    @ObservationIgnored private var record: MoveRecord?
    @ObservationIgnored private var runner: Task<Void, Never>?
    /// The project being moved now, and its run.
    @ObservationIgnored private var active: (id: String, task: Task<MoveOutcome, Never>)?

    /// `client` nil: the connection store's own clients.
    init(defaults: UserDefaults = .standard, client: (@MainActor (ServerConnection) -> APIClient)? = nil, timing: MoveTiming = MoveTiming(),
         scratch: URL = MoveScratch.directory) {
        self.defaults = defaults
        self.client = client
        self.timing = timing
        self.scratch = scratch
    }

    /// The tab appeared. The first time, a saved move is put back (without a request).
    func attach(_ connections: ConnectionStore, demo: Bool) {
        self.demo = demo
        guard self.connections == nil else { return }
        self.connections = connections
        guard !demo else { return }
        guard let data = defaults.data(forKey: MoveRecord.key), let saved = try? JSONDecoder().decode(MoveRecord.self, from: data) else { return }
        record = saved
        sourceId = saved.source
        destinationId = saved.destination
        projects = saved.projects.map { MoveProject(workspaceId: $0.workspaceId, name: "A project", phase: .paused("Shephrd was restarted. Nothing is lost; resume to go on.")) }
        restored = true
        stage = .progress
    }

    // MARK: - Machines

    var source: ServerConnection? { sourceId.flatMap { connections?.connection($0) } }
    var destination: ServerConnection? { destinationId.flatMap { connections?.connection($0) } }
    var sourceName: String { source?.name ?? "the source" }
    var destinationName: String { destination?.name ?? "the destination" }

    /// Why a server can't be picked now; nil when it can.
    static func unavailable(_ c: ServerConnection, now: Date = Date()) -> String? {
        if c.needsRepair { return "Needs pairing again" }
        if c.isExpired(now: now) { return "Its access expired. Pair it again" }
        return nil
    }

    func pick(source id: String) { sourceId = id; error = nil }
    func pick(destination id: String) { destinationId = id; error = nil }

    var canContinue: Bool {
        guard let source, let destination, source.id != destination.id else { return false }
        return sameMachine != Set([source.id, destination.id]) && Self.unavailable(source) == nil && Self.unavailable(destination) == nil && !busy
    }

    /// The running projects, and those waiting their turn.
    var isMoving: Bool { projects.contains { $0.phase.isActive } }
    /// Anything left to do, so another pair of machines has to wait.
    var isUnfinished: Bool { projects.contains { $0.phase != .moved && $0.phase != .cancelled } }

    /// "Re-pair phones on <destination>": a fresh phone pairing on the machine the projects moved to (the phones that
    /// paired with the old one find the same server id there only when it is the same server, so they pair once more).
    func startPhonePairing() async throws -> LanPairing? {
        guard let c = destination else { return nil }
        return try await api(c).startLanPairing().pairing
    }

    /// One client per connection, made again when the connection changes (paired again). Its session keeps no cache and
    /// no cookies: a manifest is the project's records, and they never land in the Mac's URL cache.
    private func api(_ c: ServerConnection) -> APIClient {
        if let made = clients[c.id], made.connection == c { return made.api }
        var api: APIClient
        if let client { api = client(c) } else {
            api = connections!.api(for: c)
            api.session.finishTasksAndInvalidate()
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.httpCookieStorage = nil
            api.session = APIClient.makeSession(fingerprint: c.fingerprint, pinned: c.isRemote, configuration: config)
        }
        let id = c.id
        api.onUnauthorized = { [weak self] in Task { @MainActor in self?.connections?.setNeedsRepair(id) } }
        clients[c.id] = (c, api)
        return api
    }

    private struct Pair { var source: APIClient; var destination: APIClient }

    /// Both clients, or a plain reason there aren't any.
    private func makePair() throws -> Pair {
        guard let source, let destination else { throw MoveProblem("One of the two machines isn't paired with this Mac any more.") }
        for c in [source, destination] { if let why = Self.unavailable(c) { throw MoveProblem("\(c.name): \(why).") } }
        return Pair(source: api(source), destination: api(destination))
    }

    struct MoveProblem: LocalizedError {
        var message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    /// Reads both machines: they must be two different servers. Then the source's projects. `adding`: more for this move.
    func openSource(adding: Bool = false) async {
        if demo { stage = .select }
        guard !demo, !busy, !isMoving || adding else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let pair = try makePair()
            let servers = try await MoveIdentities.read(source: pair.source, destination: pair.destination)
            guard servers.source.id != servers.destination.id else {
                sameMachine = Set([sourceId!, destinationId!])
                throw MoveProblem("\(sourceName) and \(destinationName) are the same machine (\(servers.source.name)). Pick another one.")
            }
            let found = try await pair.source.migrationInventory()
            let exports = try await pair.source.migrationExports()
            let jobs = try await pair.destination.migrationJobs()
            storage = try await pair.destination.migrationStorage()
            selection.update(inventory: found, exports: exports)
            let ids = MoveIdentities(source: servers.source.id, destination: servers.destination.id)
            if adding, let known = record?.servers {
                guard known == ids else { throw MoveError.identityChanged("One of the two machines is now a different server than the one this move started with. Nothing was sent.") }
                stage = .select
                return
            }
            // With no record (defaults cleared), a move between these two that isn't finished is put back from the lists.
            let left = Self.unfinished(exports: exports, jobs: jobs)
            if !left.isEmpty {
                projects = left
                record = MoveRecord(source: sourceId!, destination: destinationId!, servers: ids, projects: [])
                saveRecord()
                restored = true
                stage = .progress
            } else {
                projects = []
                record = MoveRecord(source: sourceId!, destination: destinationId!, servers: ids, projects: [])
                stage = .select
            }
        } catch { self.error = error.localizedDescription }
    }

    /// Exports with a job on this destination that didn't end.
    static func unfinished(exports: [MigrationExport], jobs: [MigrationJob]) -> [MoveProject] {
        let live = exports.filter { e in jobs.contains { $0.exportId == e.exportId && $0.state != "cancelled" } }
        let newest = Dictionary(grouping: live, by: \.workspaceId).compactMap { $0.value.max { $0.createdAt < $1.createdAt } }
        return newest.sorted { $0.createdAt < $1.createdAt }.compactMap { export in
            let movedSince = exports.contains { $0.workspaceId == export.workspaceId && $0.state == "moved" && $0.createdAt >= export.createdAt }
            guard !movedSince, let job = jobs.filter({ $0.exportId == export.exportId && $0.state != "cancelled" }).max(by: { $0.createdAt < $1.createdAt }) else { return nil }
            var p = MoveProject(workspaceId: export.workspaceId, name: export.name, export: export, job: job)
            p.phase = resting(p)
            return p
        }
    }

    /// Where a project rests when nothing here is working on it.
    private static func resting(_ p: MoveProject) -> MovePhase {
        if p.export?.state == "moved" { return .moved }
        if let job = p.job {
            switch job.state {
            case "done": return .unarchived(p.export?.error ?? "", p.export?.state == "failed" ? .changed : .notAsked)
            case "cancelled": return .cancelled
            case "waiting", "running": return .paused("It was left here. Nothing is lost; resume to go on.")
            default: return MachineMoveRelay.settled(job).phase
            }
        }
        switch p.export?.state {
        case "ready", "scanning", "blocked": return .review
        case "failed": return .changed(p.export?.error ?? "The scan didn't finish.")
        default: return .changed("Its scan is gone from the source. Scan it again.")
        }
    }

    // MARK: - Record

    private func saveRecord() {
        guard var r = record else { return }
        r.projects = projects.map { MoveRecord.Project(workspaceId: $0.workspaceId, exportId: $0.export?.exportId ?? exportId(of: $0.workspaceId)) }
        record = r
        defaults.set(try? JSONEncoder().encode(r), forKey: MoveRecord.key)
    }

    private func exportId(of workspaceId: String) -> String? { record?.projects.first { $0.workspaceId == workspaceId }?.exportId }

    /// The user is done with this move: nothing unfinished is left in it.
    func finishMove() {
        guard !isUnfinished else { return }
        defaults.removeObject(forKey: MoveRecord.key)
        record = nil
        projects = []
        selection.clear()
        restored = false
        error = nil
        stage = .machines
    }

    /// Nothing is running: lets go of this move on this Mac only (its machines may be gone). Both servers keep what they
    /// have, and picking the same two machines again puts it back.
    func putAside() {
        guard !isMoving, isUnfinished else { return }
        defaults.removeObject(forKey: MoveRecord.key)
        record = nil
        projects = []
        restored = false
        error = nil
        stage = .machines
    }

    // MARK: - Review

    /// Asks the source to scan every selected project. Nothing is written to the destination.
    func reviewSelection() async {
        if demo { projects = MachineMoveFixtures.review().filter { selection.selected.contains($0.id) }; stage = .review }
        guard !demo, !selection.selected.isEmpty else { return }
        let rows = selection.ordered
        let kept = projects.filter { p in p.phase.isActive || !rows.contains { $0.id == p.id } && p.phase != .review }
        projects = kept + rows.filter { r in !kept.contains { $0.id == r.id } }
            .map { MoveProject(workspaceId: $0.id, name: $0.project.name, exclusions: $0.project.exclusions) }
        stage = .review
        await scan(projects.filter { $0.phase == .review }.map(\.id))
    }

    /// Scan again: a scan that is ready is checked against the source first; one that isn't (or turns out stale) is redone.
    func scanAgain(_ id: String) async {
        guard !demo, let p = project(id) else { return }
        if case .changed = p.phase { update(id) { $0.phase = .review; $0.job = nil } }
        guard project(id)?.phase == .review else { return }
        stage = .review
        if let export = p.export, export.state == "ready" {
            do {
                let pair = try await checkedPair()
                let now = try await pair.source.recheckMigrationExport(export.exportId)
                update(id) { $0.export = now; $0.checkedAt = Date().timeIntervalSince1970 * 1000; $0.notice = nil }
                if now.state == "ready" { return }
            } catch {
                update(id) { $0.notice = error.localizedDescription }
                return
            }
        }
        await scan([id])
    }

    private func scan(_ ids: [String]) async {
        guard !ids.isEmpty else { return }
        error = nil
        for id in ids { update(id) { $0.notice = nil } }
        saveRecord()
        do {
            let pair = try await checkedPair()
            let started = try await pair.source.startMigrationExports(ids)
            for e in started { update(e.workspaceId) { if ids.contains($0.id) { $0.export = e; $0.checkedAt = nil; $0.notice = nil } } }
            saveRecord()
            storage = try? await pair.destination.migrationStorage()
        } catch {
            self.error = error.localizedDescription
            // The next poll clears the line above; this one stays with what wasn't scanned.
            for id in ids { update(id) { $0.notice = error.localizedDescription } }
        }
    }

    /// Both clients, with the servers behind them being the ones this move started with.
    private func checkedPair() async throws -> Pair {
        let pair = try makePair()
        guard let servers = record?.servers else { throw MoveProblem("Pick the two machines again.") }
        let now = try await MoveIdentities.read(source: pair.source, destination: pair.destination)
        guard now.source.id == servers.source, now.destination.id == servers.destination else {
            throw MoveError.identityChanged("One of the two machines is now a different server than the one this move started with. Nothing was sent.")
        }
        return pair
    }

    var reviewing: [MoveProject] { projects.filter { $0.phase == .review } }
    var ready: [MoveProject] { projects.filter(\.isReady) }
    var isScanning: Bool { reviewing.contains(where: \.isScanning) }
    /// The meter: what is about to move in the review, what is left to move otherwise.
    var disk: MoveDisk {
        let counted = stage == .progress ? projects.filter { $0.phase != .moved && $0.phase != .cancelled && $0.job?.state != "done" } : projects.filter { $0.isReady || $0.phase.isActive }
        return MoveDisk(storage: storage, exports: counted.compactMap(\.export))
    }
    var canStart: Bool { !ready.isEmpty && !isScanning && disk.fits }

    /// The user said yes to everything that is ready.
    func start() {
        guard canStart else { return }
        if demo { projects = MachineMoveFixtures.progress(); stage = .progress }
        guard !demo else { return }
        for p in ready { update(p.id) { $0.phase = .queued; $0.sent = 0; $0.total = 0 } }
        restored = false
        saveRecord()
        stage = .progress
        runQueue()
    }

    // MARK: - Moving

    private func project(_ id: String) -> MoveProject? { projects.first { $0.id == id } }

    private func update(_ id: String, _ edit: (inout MoveProject) -> Void) {
        guard let i = projects.firstIndex(where: { $0.id == id }) else { return }
        var p = projects[i]
        edit(&p)
        if p != projects[i] { projects[i] = p }
    }

    private func runQueue() {
        guard runner == nil, !demo else { return }
        runner = Task { [weak self] in
            while let self, let next = self.projects.first(where: { $0.phase == .queued }) { await self.run(next) }
            self?.runner = nil
            // One queued while the last one was ending.
            if self?.projects.contains(where: { $0.phase == .queued }) == true { self?.runQueue() }
        }
    }

    private func run(_ p: MoveProject) async {
        let relay: MachineMoveRelay
        do { relay = try makeRelay(p.id) } catch {
            return settle(p.id, MoveOutcome(phase: .paused(error.localizedDescription), stopsAll: true))
        }
        guard let export = p.export else { return settle(p.id, MoveOutcome(phase: .changed("Its scan is gone from the source. Scan it again."))) }
        update(p.id) { $0.retryFirst = false; $0.phase = .preparing }
        let task = Task.detached { await relay.run(export: export, retry: p.retryFirst) }
        active = (p.id, task)
        let outcome = await task.value
        active = nil
        settle(p.id, outcome)
    }

    private func makeRelay(_ id: String) throws -> MachineMoveRelay {
        let pair = try makePair()
        guard let servers = record?.servers else { throw MoveProblem("Pick the two machines again.") }
        return MachineMoveRelay(source: pair.source, destination: pair.destination, identities: servers, timing: timing, scratch: scratch) { [weak self] in self?.apply($0, to: id) }
    }

    private func settle(_ id: String, _ outcome: MoveOutcome) {
        // A cancel asked for meanwhile decides where it ends up.
        if project(id)?.phase != .cancelling {
            update(id) {
                $0.phase = outcome.phase
                // A finished job that couldn't be followed to its end is two live copies, whatever got in the way.
                if case .paused(let why) = outcome.phase, $0.job?.state == "done" {
                    $0.phase = .unarchived(why == "Paused." ? "" : why, why == "Paused." ? .notAsked : why == MoveError.unauthorized.localizedDescription ? .pairAgain : .unreachable)
                }
            }
        }
        if outcome.stopsAll, case .paused(let why) = outcome.phase {
            for p in projects where p.phase == .queued { update(p.id) { $0.phase = .paused(why) } }
        } else if outcome.stopsAll {
            for p in projects where p.phase == .queued { update(p.id) { $0.phase = .paused("Stopped with the project before it.") } }
        }
        saveRecord()
    }

    private func apply(_ event: MoveEvent, to id: String) {
        if case .storage(let s) = event { storage = s }
        update(id) { p in
            switch event {
            case .phase(let phase): if p.phase != .cancelling { p.phase = phase }
            case .export(let e): p.export = e
            case .job(let j): p.job = j
            case .exclusions(let x): p.exclusions = x
            case .bytes(let sent, let total): p.sent = sent; p.total = total
            case .storage: break
            }
        }
    }

    // MARK: - Actions

    func perform(_ action: MoveAction, on id: String) async {
        guard !demo, let p = project(id), MoveAction.available(for: p).contains(action),
              MoveAction.isEnabled(action, for: p, storage: storage) else { return }
        switch action {
        case .review: stage = .review
        case .scanAgain: await scanAgain(id)
        case .retry, .resume, .finish: await queue(id)
        case .pause: await pause(id)
        case .cancel: await cancel(id)
        case .assist: await assist(id)
        }
    }

    /// Back in line. After a restart the servers are asked first what the project is.
    private func queue(_ id: String) async {
        if project(id)?.export == nil { await reconcile() }
        guard let p = project(id), p.export != nil else {
            if error == nil { update(id) { $0.phase = .changed("Its scan is gone from the source. Scan it again.") } }
            return
        }
        switch p.phase {
        case .paused, .stopped, .unarchived: break
        default: return
        }
        update(id) {
            $0.notice = nil
            $0.retryFirst = ["failed", "blocked", "paused"].contains($0.job?.state ?? "")
            $0.phase = .queued
        }
        restored = false
        runQueue()
    }

    private func pause(_ id: String) async {
        guard let p = project(id) else { return }
        if p.phase == .queued { return update(id) { $0.phase = .paused("Paused.") } }
        guard let running = active, running.id == id else { return }
        running.task.cancel()
        // It may have ended some other way just then; `settle` says where it is.
        guard case .paused = await running.task.value.phase else { return }
        // The bytes have stopped; the destination's own steps stop when it answers.
        guard let job = project(id)?.job, job.state == "waiting" || job.state == "running" else { return }
        do {
            let pair = try await checkedPair()
            let now = try await pair.destination.migrationJob(job.id, .pause)
            update(id) { $0.job = now; $0.notice = nil }
        } catch { update(id) { $0.notice = "The destination wasn't told to pause: \(error.localizedDescription)" } }
    }

    private func cancel(_ id: String) async {
        guard let before = project(id)?.phase else { return }
        update(id) { $0.phase = .cancelling }
        if let running = active, running.id == id {
            running.task.cancel()
            _ = await running.task.value
        }
        let exportId = project(id)?.export?.exportId ?? exportId(of: id)
        do {
            let relay = try makeRelay(id)
            var outcome = MoveOutcome(phase: .cancelled)
            if let exportId { outcome = await relay.cancel(exportId: exportId) }
            // Too late: it goes on, as it would have.
            let goesOn = before.isActive && project(id)?.job?.state == "running" && outcome.phase != .cancelled && !outcome.stopsAll
            update(id) {
                if outcome.phase != .cancelled, case .paused(let why) = outcome.phase { $0.notice = why }
                // A scan that couldn't be cancelled is still a scan.
                $0.phase = before == .review && outcome.phase != .cancelled ? .review : goesOn ? .queued : outcome.phase
            }
            if goesOn { runQueue() }
        } catch {
            update(id) { $0.phase = before.isActive ? .paused("Paused.") : before; $0.notice = "It wasn't cancelled: \(error.localizedDescription)" }
        }
        if before == .review, project(id)?.phase == .cancelled { projects.removeAll { $0.id == id } }
        saveRecord()
        if projects.isEmpty, stage == .review { stage = .select }
    }

    private func assist(_ id: String) async {
        guard let job = project(id)?.job else { return }
        do {
            let pair = try await checkedPair()
            do {
                let now = try await pair.destination.migrationJob(job.id, .assist)
                update(id) { $0.job = now; $0.notice = nil }
            } catch let refused as APIClient.APIError {
                guard case .http(409, _) = refused else { throw refused }
                let now = try await pair.destination.migrationJob(job.id)
                update(id) { $0.job = now; $0.notice = refused.localizedDescription }
            }
        } catch { update(id) { $0.notice = error.localizedDescription } }
    }

    // MARK: - Polling

    /// Reads both servers every 2 s while the tab shows; the run itself polls its own job when it doesn't.
    func watch() async {
        guard !demo else { return }
        while !Task.isCancelled {
            if stage == .review || stage == .progress, record != nil { await reconcile() }
            do { try await Task.sleep(for: timing.poll) } catch { return }
        }
    }

    /// Brings every project in line with the two servers. Reads only.
    func reconcile() async {
        guard !demo, record != nil, !projects.isEmpty else { return }
        do {
            let pair = try await checkedPair()
            let exports = try await pair.source.migrationExports()
            let jobs = try await pair.destination.migrationJobs()
            storage = try await pair.destination.migrationStorage()
            error = nil
            for p in projects { reconcile(p.id, exports: exports, jobs: jobs) }
        } catch is CancellationError {
        } catch { self.error = error.localizedDescription }
    }

    private func reconcile(_ id: String, exports: [MigrationExport], jobs: [MigrationJob]) {
        guard let p = project(id), active?.id != id, p.phase != .cancelling else { return }
        let known = p.export?.exportId ?? exportId(of: id)
        // One export of this Workspace: the one this move knows, else its newest.
        let mine = exports.filter { $0.workspaceId == id }
        guard let export = mine.first(where: { $0.exportId == known }) ?? (known == nil ? mine.max { $0.createdAt < $1.createdAt } : nil) else {
            if p.export == nil, case .paused = p.phase { update(id) { $0.phase = .changed("Its scan is gone from the source. Scan it again.") } }
            return
        }
        let job = jobs.filter { $0.exportId == export.exportId }.max { $0.createdAt < $1.createdAt }
        let fresh = p.export == nil, wasFailed = p.job?.state == "failed", mayWrite = !restored
        update(id) { p in
            p.name = export.name
            if (p.export?.updatedAt ?? 0) <= export.updatedAt { p.export = export }
            if let job, (p.job?.updatedAt ?? 0) <= job.updatedAt { p.job = job }
            // A source that says it is archived settles it; a first look after a restart does too.
            if export.state == "moved" { p.phase = .moved }
            else if fresh, case .paused = p.phase { p.phase = Self.resting(p) }
            else if case .stopped = p.phase { p.phase = Self.after(p, wasFailed: wasFailed, mayWrite: mayWrite) }
            else if case .paused = p.phase, p.job?.state == "done" || p.job?.state == "cancelled" { p.phase = Self.resting(p) }
        }
        if project(id)?.phase == .queued { runQueue() }
    }

    /// A stopped project whose job moved on (an agent's fix passed the check, another Mac retried it).
    private static func after(_ p: MoveProject, wasFailed: Bool, mayWrite: Bool) -> MovePhase {
        guard let job = p.job, case .stopped(let was) = p.phase else { return p.phase }
        switch job.state {
        // Handed to an agent, and its fix passed the check: go on by itself, but never on a move put back after a launch.
        case "running", "waiting", "done": return wasFailed && job.assist != nil ? (mayWrite ? .queued : resting(p)) : p.phase
        case "cancelled": return .cancelled
        case "failed", "blocked", "paused": return .stopped(job.problem ?? was)
        default: return p.phase
        }
    }

    // MARK: - Fixtures

    /// Demo mode and the off-screen render: shows this and sends nothing.
    func show(stage: Stage, connections: ConnectionStore, source: String?, destination: String?, selection: MoveSelection = MoveSelection(),
              projects: [MoveProject] = [], storage: MigrationStorage? = nil, error: String? = nil, sameMachine: Set<String>? = nil) {
        demo = true
        self.connections = connections
        self.stage = stage
        sourceId = source
        destinationId = destination
        self.selection = selection
        self.projects = projects
        self.storage = storage
        self.error = error
        self.sameMachine = sameMachine
        // The render aims This Mac at a dead port so nothing reaches 4848; show the address a real This Mac has.
        localHostLabel = "127.0.0.1:4848"
    }

    /// Set only by `show`: the address the fixtures give This Mac.
    @ObservationIgnored private(set) var localHostLabel: String?

    /// `host:port` under a machine's name.
    func hostLabel(_ c: ServerConnection) -> String { c.isRemote ? c.hostLabel : (localHostLabel ?? c.hostLabel) }
}
