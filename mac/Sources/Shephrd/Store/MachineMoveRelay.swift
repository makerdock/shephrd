import CryptoKit
import Foundation

// The per-project pipeline of a move: source → Mac → destination, over two clients that know nothing of each other.
// upload → recheck → start → follow → receipt. The servers hold the durable truth; this keeps nothing between runs.

/// Where a project is, as the Move tab shows it.
enum MovePhase: Equatable, Sendable {
    /// Being scanned, or scanned and waiting for the user's yes.
    case review
    case queued
    /// Creating the job and reading the manifest.
    case preparing
    case sending
    /// Asking the source whether it changed since the scan.
    case rechecking
    /// Cloning, restoring, importing, verifying on the destination.
    case working
    /// Posting the receipt to the source.
    case archiving
    case moved
    /// Verified on the destination, but the source's records are not archived: both copies are live.
    case unarchived(String, MoveHold)
    /// Stopped without a fault: the network, the user, an expired pairing.
    case paused(String)
    /// Stopped by a problem the user or an agent has to settle.
    case stopped(MigrationProblem)
    /// The source changed (or its scan is gone): it has to be scanned again.
    case changed(String)
    case cancelling
    case cancelled

    /// The runner is, or will be, working on it.
    var isActive: Bool {
        switch self {
        case .queued, .preparing, .sending, .rechecking, .working, .archiving, .cancelling: return true
        default: return false
        }
    }
}

/// Why the source isn't archived, which decides whether asking it again can help.
enum MoveHold: Equatable, Sendable {
    /// It wasn't asked yet, as far as this Mac knows.
    case notAsked
    case unreachable
    case pairAgain
    /// It said no because an agent is mid-turn there.
    case agentWorking
    /// It said no for good: its commits, stashes or files are no longer what was sent. A new scan can't help either, the
    /// destination takes a project once.
    case changed

    /// Reads the source's refusal (`Exports.receive`). It lists an agent alone, or first what changed for good.
    static func refusal(_ message: String) -> MoveHold {
        message.contains("changed since it was scanned (an agent is working") ? .agentWorking : .changed
    }
}

/// What a run reports on the way, in order.
enum MoveEvent: Sendable {
    case phase(MovePhase)
    case export(MigrationExport)
    case job(MigrationJob)
    case storage(MigrationStorage)
    case exclusions([MigrationExclusion])
    /// Bytes on the destination, of how many.
    case bytes(sent: Int64, total: Int64)
}

/// How a run ended.
struct MoveOutcome: Equatable, Sendable {
    var phase: MovePhase
    /// Nothing else should run either: a refused token, a different server, read-only.
    var stopsAll = false
}

/// The two servers a move was started with. Read again on every run and before the receipt.
struct MoveIdentities: Codable, Hashable, Sendable {
    var source: String
    var destination: String

    static func read(source: APIClient, destination: APIClient) async throws -> (source: ServerInfo, destination: ServerInfo) {
        (try await source.moveServerInfo(), try await destination.moveServerInfo())
    }
}

/// Waiting, so a test doesn't.
struct MoveTiming: Sendable {
    var poll: Duration = .seconds(2)
    /// Before each retry of a request that failed in passing; as many retries as there are entries.
    var backoff: [Duration] = [1, 2, 4, 8, 15].map { .seconds($0) }
    var sleep: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
}

/// The manifest's private file on the Mac: it holds the project's records, so it is owner-only, in the app's own
/// temporary folder, never trusted if left over, and gone as soon as its bytes are sent.
enum MoveScratch {
    static var directory: URL { FileManager.default.temporaryDirectory.appending(path: "dev.shephrd.mac.move", directoryHint: .isDirectory) }

    static func create(in dir: URL) throws -> URL {
        let fm = FileManager.default
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = dir.appending(path: "\(UUID().uuidString).manifest")
        guard fm.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        return file
    }

    /// On launch: manifests a quit or a crash left behind.
    static func removeLeftovers(in dir: URL = directory) {
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        for f in files where f.pathExtension == "manifest" { try? FileManager.default.removeItem(at: f) }
    }
}

struct MachineMoveRelay: Sendable {
    /// `LIMITS` in server/src/machine-move/manifest.ts.
    static let maxManifestBytes: Int64 = 64 * 1024 * 1024
    static let maxBlobs = 20_000
    static let maxBlobBytes: Int64 = 4 * 1024 * 1024 * 1024

    let source: APIClient
    let destination: APIClient
    let identities: MoveIdentities
    var timing = MoveTiming()
    var scratch = MoveScratch.directory
    let report: @MainActor @Sendable (MoveEvent) -> Void

    /// Ends a run early with how it ended.
    private struct Stop: Error { var outcome: MoveOutcome }

    private func stop(_ phase: MovePhase, all: Bool = false) -> Stop { Stop(outcome: MoveOutcome(phase: phase, stopsAll: all)) }
    private func problem(_ code: String, _ message: String) -> Stop {
        stop(.stopped(MigrationProblem(code: code, message: message, command: nil)))
    }

    // MARK: - Run

    /// Moves one project as far as it goes. `retry` first tells the job to pick up its failed, blocked or paused step.
    func run(export: MigrationExport, retry: Bool = false) async -> MoveOutcome {
        do {
            await report(.phase(.preparing))
            try await checkIdentities()
            let current = try await again { try await source.migrationExport(export.exportId) }
            await report(.export(current))
            return try await move(current, agreedTo: export, retry: retry)
        } catch { return outcome(for: error) }
    }

    /// Turns any error into how the run ended.
    private func outcome(for error: Error) -> MoveOutcome {
        switch error {
        case let s as Stop: return s.outcome
        case is CancellationError: return MoveOutcome(phase: .paused("Paused."))
        case MoveError.unauthorized, MoveError.certificate, MoveError.readOnly, MoveError.identityChanged:
            return MoveOutcome(phase: .paused(error.localizedDescription), stopsAll: true)
        case is MoveError:
            return MoveOutcome(phase: .stopped(MigrationProblem(code: "network", message: error.localizedDescription, command: nil)))
        case let e where Self.isTransient(e):
            return MoveOutcome(phase: .paused("The connection was lost. What was sent is kept; resume when it's back."))
        default:
            return MoveOutcome(phase: .stopped(MigrationProblem(code: "internal", message: error.localizedDescription, command: nil)))
        }
    }

    private func move(_ export: MigrationExport, agreedTo: MigrationExport, retry: Bool) async throws -> MoveOutcome {
        if export.state == "moved" { return MoveOutcome(phase: .moved) }
        guard export.state == "ready" else {
            // Two live copies are worse than a stale scan: say so first.
            let jobs = try await again { try await destination.migrationJobs() }
            if let done = jobs.first(where: { $0.exportId == export.exportId && $0.state == "done" }) {
                await report(.job(done))
                return MoveOutcome(phase: .unarchived(export.error ?? "The source won't archive this scan.", .changed))
            }
            throw stop(.changed(export.error ?? export.blockers.first?.message ?? "The scan isn't ready. Scan it again."))
        }
        guard let repo = export.repo, let estimate = export.estimate, let sha = export.manifestSha256, MoveIds.isSha256(sha) else {
            throw problem("incompatible", "The source's scan is incomplete. Scan it again.")
        }
        // What the user said yes to is what moves.
        if let agreed = agreedTo.manifestSha256, agreed != sha { throw stop(.changed("The project was scanned again since you reviewed it.")) }
        guard export.manifestBytes > 0, export.manifestBytes <= Self.maxManifestBytes else {
            throw problem("incompatible", "The project's records are larger than a move can carry.")
        }

        await report(.storage(try await again { try await destination.migrationStorage() }))
        var job = try await again {
            try await destination.createMigrationJob(MigrationJobRequest(exportId: export.exportId, manifestSha256: sha, manifestBytes: export.manifestBytes,
                                                                         repo: repo, name: export.name, estimate: estimate))
        }
        try check(job, export)
        await report(.job(job))
        if retry, ["failed", "blocked", "paused"].contains(job.state) {
            job = try await again { try await destination.migrationJob(job.id, .retry) }
            try check(job, export)
            await report(.job(job))
        }

        // A job goes back to `waiting` when the destination dropped something; more than a few times is a fault.
        for _ in 0..<3 {
            if job.state == "waiting" {
                try await upload(export, repo: repo, sha: sha, job: job)
                job = try await start(export, job: job)
            }
            job = try await follow(job, export)
            switch job.state {
            case "waiting": continue
            case "done": return try await receipt(export, sha: sha, job: job)
            default: return Self.settled(job)
            }
        }
        throw problem("checksum", "The destination keeps asking for the files again.")
    }

    private func check(_ job: MigrationJob, _ export: MigrationExport) throws {
        guard job.exportId == export.exportId else { throw problem("incompatible", "The destination answered with another project's job.") }
    }

    /// How a job that isn't moving on by itself shows.
    static func settled(_ job: MigrationJob) -> MoveOutcome {
        switch job.state {
        case "cancelled": return MoveOutcome(phase: .cancelled)
        case "paused" where job.problem == nil: return MoveOutcome(phase: .paused("Paused."))
        default:
            return MoveOutcome(phase: .stopped(job.problem ?? MigrationProblem(code: "internal", message: "The destination stopped (\(job.state)).", command: nil)))
        }
    }

    // MARK: - Identity

    private func checkIdentities() async throws {
        let now = try await again { try await MoveIdentities.read(source: source, destination: destination) }
        guard now.source.id == identities.source else {
            throw MoveError.identityChanged("The source is now a different server (\(now.source.name)) than the one this move started with. Nothing was sent.")
        }
        guard now.destination.id == identities.destination else {
            throw MoveError.identityChanged("The destination is now a different server (\(now.destination.name)) than the one this move started with. Nothing was sent.")
        }
        guard identities.source != identities.destination else { throw MoveError.identityChanged("The source and the destination are the same machine.") }
    }

    // MARK: - Upload

    private func upload(_ export: MigrationExport, repo: RepoIdentity, sha: String, job: MigrationJob) async throws {
        let file = try MoveScratch.create(in: scratch)
        defer { try? FileManager.default.removeItem(at: file) }
        let head = try await manifest(export, repo: repo, sha: sha, into: file)
        await report(.exclusions(head.exclusions))

        var blobs: [MigrationBlob] = []
        var seen: Set<String> = []
        for b in head.blobs {
            guard MoveIds.isSha256(b.sha256), b.bytes >= 0, b.bytes <= Self.maxBlobBytes else { throw problem("incompatible", "The project lists a file this app doesn't accept.") }
            // One content can stand in several places; it is sent once.
            if seen.insert(b.sha256).inserted { blobs.append(b) }
        }
        guard blobs.count <= Self.maxBlobs else { throw problem("incompatible", "The project has too many files.") }

        let total = blobs.reduce(export.manifestBytes) { $0 + $1.bytes }
        await report(.phase(.sending))
        var before: Int64 = 0
        await report(.bytes(sent: 0, total: total))

        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        try await send(.manifest, bytes: export.manifestBytes, job: job, done: before, total: total) { offset, length in
            try handle.seek(toOffset: UInt64(offset))
            return try handle.read(upToCount: Int(length)) ?? Data()
        }
        before += export.manifestBytes

        var stored = Set(job.blobsStored)
        // A destination that lost a blob meanwhile gets a second round.
        for _ in 0..<2 {
            before = export.manifestBytes
            for b in blobs {
                if !stored.contains(b.sha256) {
                    try await send(.blob(b.sha256), bytes: b.bytes, job: job, done: before, total: total) { offset, length in
                        try await source.migrationChunk(get: .blob(b.sha256), export: export.exportId, offset: offset, expected: length)
                    }
                }
                before += b.bytes
                await report(.bytes(sent: before, total: total))
            }
            let now = try await again { try await destination.migrationJob(job.id) }
            await report(.job(now))
            guard now.state == "waiting" else { return }
            stored = Set(now.blobsStored)
            if seen.isSubset(of: stored) { return }
        }
        throw problem("checksum", "Some files didn't arrive whole on the destination.")
    }

    /// Downloads the manifest, checks it against the scan's hash, and reads only its head.
    private func manifest(_ export: MigrationExport, repo: RepoIdentity, sha: String, into file: URL) async throws -> MigrationManifestHead {
        let out = try FileHandle(forWritingTo: file)
        var hash = SHA256()
        var at: Int64 = 0
        do {
            defer { try? out.close() }
            while at < export.manifestBytes {
                let offset = at
                let chunk = try await again { try await source.migrationChunk(get: .manifest, export: export.exportId, offset: offset, expected: export.manifestBytes - offset) }
                hash.update(data: chunk)
                try out.write(contentsOf: chunk)
                at += Int64(chunk.count)
            }
        }
        guard hash.finalize().map({ String(format: "%02x", $0) }).joined() == sha else {
            throw problem("checksum", "The project's records arrived damaged from the source. Nothing was sent.")
        }
        guard let head = try? JSONDecoder().decode(MigrationManifestHead.self, from: Data(contentsOf: file, options: .mappedIfSafe)) else {
            throw problem("incompatible", "The source's records are in a format this app doesn't know. Nothing was sent.")
        }
        guard head.format == "shephrd-migration", head.version == 1 else {
            throw problem("incompatible", "The source's records are from a newer Shephrd. Update this app, then try again.")
        }
        guard head.exportId == export.exportId, head.source.serverId == identities.source, head.repo.key == repo.key else {
            throw problem("checksum", "The records name another project or another server. Nothing was sent.")
        }
        return head
    }

    /// Sends one item from wherever the destination says it stopped, one chunk in memory at a time. Without an earlier
    /// answer the first chunk goes out at 0, and a wrong-offset answer gives the position.
    private func send(_ item: APIClient.MigrationItem, bytes: Int64, job: MigrationJob, done: Int64, total: Int64,
                      read: (_ offset: Int64, _ length: Int64) async throws -> Data) async throws {
        var offset: Int64 = 0, stalls = 0, restarts = 0
        while true {
            try Task.checkCancellation()
            let at = offset, length = min(APIClient.migrationChunkBytes, bytes - offset)
            let chunk: Data
            do {
                if length == 0 { chunk = Data() } else { chunk = try await again { try await read(at, length) } }
            } catch APIClient.APIError.http(409, let body) {
                throw await changed(job, Self.message(body))
            }
            guard Int64(chunk.count) <= length, length == 0 || !chunk.isEmpty else { throw MoveError.badChunk("A chunk has the wrong length.") }
            let answer: MigrationUpload
            do {
                answer = try await again { try await destination.migrationChunk(put: chunk, item, job: job.id, offset: at) }
            } catch APIClient.APIError.http(422, let body) {
                // The destination dropped what didn't match its hash: once from the start, then it is the user's call.
                restarts += 1
                guard restarts < 2 else { throw problem("checksum", Self.message(body) ?? "A file arrived damaged on the destination.") }
                offset = 0
                continue
            } catch let error as APIClient.APIError {
                // A job that stopped taking bytes (short of disk, cancelled elsewhere) says why itself.
                guard case .http = error, !Self.isTransient(error), let now = try? await destination.migrationJob(job.id), now.state != "waiting" else { throw error }
                await report(.job(now))
                throw Stop(outcome: Self.settled(now))
            }
            if answer.complete { return }
            guard answer.stored >= 0, answer.stored <= bytes else { throw problem("internal", "The destination answered with an impossible position.") }
            stalls = answer.stored > offset ? 0 : stalls + 1
            // Not going forward: a job that stopped taking bytes says why itself.
            if stalls > 0, let now = try? await destination.migrationJob(job.id), now.state != "waiting" {
                await report(.job(now))
                throw Stop(outcome: Self.settled(now))
            }
            guard stalls < 5 else { throw problem("internal", "The destination isn't storing what it is sent.") }
            offset = answer.stored
            await report(.bytes(sent: done + offset, total: total))
        }
    }

    // MARK: - Recheck, start, follow

    /// Asks the source once more whether it changed, then starts the job: once, and only while it is `waiting`.
    private func start(_ export: MigrationExport, job: MigrationJob) async throws -> MigrationJob {
        var job = try await again { try await destination.migrationJob(job.id) }
        await report(.job(job))
        guard job.state == "waiting" else { return job }
        await report(.phase(.rechecking))
        let checked = try await again { try await source.recheckMigrationExport(export.exportId) }
        await report(.export(checked))
        guard checked.state == "ready", checked.manifestSha256 == export.manifestSha256 else {
            throw await changed(job, checked.error ?? checked.blockers.first?.message)
        }
        var pauses: [Duration?] = timing.backoff
        pauses.append(nil)
        for pause in pauses {
            do {
                job = try await destination.migrationJob(job.id, .start)
                break
            } catch where Self.isTransient(error) {
                // The answer may be what got lost: look before asking again.
                guard let pause else { throw error }
                try await timing.sleep(pause)
                let now = try await again { try await destination.migrationJob(job.id) }
                if now.state != "waiting" { job = now; break }
            }
        }
        await report(.job(job))
        return job
    }

    /// The source isn't what was scanned: nothing is imported yet, so the destination's half is dropped and the source
    /// stays as it is.
    private func changed(_ job: MigrationJob, _ why: String?) async -> Stop {
        if let cancelled = try? await again({ try await destination.migrationJob(job.id, .cancel) }) { await report(.job(cancelled)) }
        return stop(.changed(why ?? "The project changed since it was scanned. Scan it again."))
    }

    /// Polls the job until it stops running.
    private func follow(_ first: MigrationJob, _ export: MigrationExport) async throws -> MigrationJob {
        var job = first
        guard job.state == "running" else { return job }
        await report(.phase(.working))
        while job.state == "running" {
            try await timing.sleep(timing.poll)
            let id = job.id
            job = try await again { try await destination.migrationJob(id) }
            try check(job, export)
            await report(.job(job))
            if let s = job.storage { await report(.storage(s)) }
        }
        return job
    }

    // MARK: - Receipt

    private func receipt(_ export: MigrationExport, sha: String, job: MigrationJob) async throws -> MoveOutcome {
        await report(.phase(.archiving))
        try await checkIdentities()
        let data = try await again { try await destination.migrationJobData(job.id) }
        guard let now = try? JSONDecoder().decode(MigrationJob.self, from: data), now.state == "done", now.exportId == export.exportId,
              let raw = MoveJSON.member("receipt", of: data), let receipt = try? JSONDecoder().decode(MigrationReceipt.self, from: raw) else {
            throw problem("verify", "The destination says it is done but didn't say what it checked, so the source was left as it is.")
        }
        guard receipt.exportId == export.exportId, receipt.manifestSha256 == sha,
              receipt.destination.serverId == identities.destination, identities.destination != identities.source else {
            throw problem("verify", "What the destination checked isn't what was sent, so the source was left as it is.")
        }
        do {
            let moved = try await source.postMigrationReceipt(export.exportId, receipt: raw)
            await report(.export(moved))
            if moved.state == "moved" { return MoveOutcome(phase: .moved) }
            return MoveOutcome(phase: .unarchived(moved.error ?? "The source hasn't archived it yet.", .notAsked))
        } catch let error as CancellationError { throw error
        } catch MoveError.unauthorized {
            return MoveOutcome(phase: .unarchived(MoveError.unauthorized.localizedDescription, .pairAgain), stopsAll: true)
        } catch let error as APIClient.APIError {
            guard case .http(let status, _) = error, (400..<500).contains(status), !Self.isTransient(error) else {
                return MoveOutcome(phase: .unarchived(error.localizedDescription, .unreachable))
            }
            return MoveOutcome(phase: .unarchived(error.localizedDescription, .refusal(error.localizedDescription)))
        } catch { return MoveOutcome(phase: .unarchived(error.localizedDescription, .unreachable)) }
    }

    // MARK: - Cancel

    /// Cancels the destination's job, then drops the source's staging. The source is left exactly as it was: nothing is
    /// dropped unless the job is really cancelled (a job past its import answers 409 and goes on).
    func cancel(exportId: String) async -> MoveOutcome {
        do {
            try await checkIdentities()
            if var job = try await again({ try await destination.migrationJobs() }).filter({ $0.exportId == exportId }).max(by: { $0.createdAt < $1.createdAt }) {
                if job.state != "cancelled" && job.state != "done" {
                    let id = job.id
                    do { job = try await again { try await destination.migrationJob(id, .cancel) } } catch APIClient.APIError.http(409, _) {
                        job = try await again { try await destination.migrationJob(id) }
                    }
                }
                await report(.job(job))
                if job.state == "done" { return MoveOutcome(phase: .unarchived("It finished before it could be cancelled.", .notAsked)) }
                guard job.state == "cancelled" else {
                    return MoveOutcome(phase: job.state == "running" ? .paused("It is too late to cancel: the destination is already importing it.") : Self.settled(job).phase)
                }
            }
            do { try await again { try await source.dropMigrationExport(exportId) } } catch APIClient.APIError.http(let status, _) where status == 404 || status == 409 {
                // Already gone, or already moved: nothing of this Mac's is left there.
            }
            return MoveOutcome(phase: .cancelled)
        } catch { return outcome(for: error) }
    }

    // MARK: - Retrying

    /// Repeats a request that is safe to repeat while it fails in passing.
    private func again<T>(_ body: () async throws -> T) async throws -> T {
        for pause in timing.backoff {
            do { return try await body() } catch where Self.isTransient(error) {
                try Task.checkCancellation()
                try await timing.sleep(pause)
            }
        }
        return try await body()
    }

    /// A lost connection, a server restarting, a busy server or its audit log (503).
    static func isTransient(_ error: Error) -> Bool {
        switch error {
        case let e as URLError: return e.code != .cancelled
        case APIClient.APIError.http(let status, _): return status == 408 || status == 429 || (500..<600).contains(status) && status != 507
        default: return false
        }
    }

    /// The text of an error answer: `{error}` or `{problem: {message}}`.
    private static func message(_ body: String) -> String? {
        struct Answer: Decodable { var error: String?; var problem: MigrationProblem? }
        guard let a = try? JSONDecoder().decode(Answer.self, from: Data(body.utf8)) else { return nil }
        return a.problem?.message ?? a.error
    }
}
