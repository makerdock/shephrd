import Foundation

// The migration routes (packages/shared/src/migration.ts, "Transfer and jobs: the HTTP contract"), as the Mac's relay
// calls them. Every request is built from this client's own base URL and a path made here, carries only this client's
// token, and refuses redirects: no URL a server hands over is ever followed.

/// Why a relay request didn't give an answer, beyond a plain HTTP error.
enum MoveError: LocalizedError, Equatable {
    /// `--read-only`: nothing but GETs leaves the Mac.
    case readOnly
    /// The server refused this Mac's token.
    case unauthorized
    /// The server answered with a redirect, which is never followed.
    case redirected
    /// The server's certificate is not the one it was paired with.
    case certificate
    /// An id or hash a server sent can't be part of a path.
    case badId
    /// A chunk was empty, or longer than the limit or than what was still expected.
    case badChunk(String)
    /// A different server than the one the move started with.
    case identityChanged(String)

    var errorDescription: String? {
        switch self {
        case .readOnly: return "This app is in read-only mode, so nothing was sent."
        case .unauthorized: return "The server no longer accepts this Mac. Pair it again, then resume."
        case .redirected: return "The server answered with a redirect, which a move never follows."
        case .certificate: return "The server's certificate isn't the one this Mac paired with. Nothing was sent."
        case .badId: return "The server sent an id this app doesn't accept."
        case .badChunk(let m), .identityChanged(let m): return m
        }
    }
}

/// One task's delegate for the relay: refuses redirects, and answers the certificate check exactly as the session does
/// (`PinningDelegate`), since an async task asks its own delegate first.
private final class MoveTaskDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let pinning: PinningDelegate?

    init(_ api: APIClient) { pinning = api.isRemote ? PinningDelegate(fingerprint: api.fingerprint) : nil }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let pinning else { return completionHandler(.performDefaultHandling, nil) }
        pinning.urlSession(session, didReceive: challenge, completionHandler: completionHandler)
    }
}

extension APIClient {
    /// The contract's chunk size, in both directions.
    static let migrationChunkBytes: Int64 = 4 * 1024 * 1024
    /// 4 MB over a slow tailnet.
    static let migrationChunkTimeout: TimeInterval = 180

    // MARK: Identity

    /// `GET /server`: which server this is, through the move relay's redirect and token checks (`serverInfo()` is the plain one).
    func moveServerInfo() async throws -> ServerInfo { try await move("GET", "server") }

    // MARK: Either side

    func migrationStorage() async throws -> MigrationStorage { try await move("GET", "migration/storage") }

    // MARK: Source

    func migrationInventory() async throws -> MigrationInventory {
        try await move("GET", "migration/inventory", timeout: APIClient.slowTimeout)
    }

    func migrationExports() async throws -> [MigrationExport] { try await move("GET", "migration/exports") }

    func migrationExport(_ id: String) async throws -> MigrationExport {
        try await move("GET", "migration/exports/\(Self.moveId(id))")
    }

    /// Starts a scan of each Workspace: the same unfinished export again, or a new one after `failed` / `blocked`.
    func startMigrationExports(_ workspaceIds: [String]) async throws -> [MigrationExport] {
        try await move("POST", "migration/exports", body: ["workspaceIds": workspaceIds], timeout: APIClient.slowTimeout)
    }

    /// Has the project changed since it was scanned? Changed → `failed`, with why.
    func recheckMigrationExport(_ id: String) async throws -> MigrationExport {
        try await move("POST", "migration/exports/\(Self.moveId(id))/recheck", timeout: Self.migrationChunkTimeout)
    }

    /// Posts the destination's receipt as the bytes it sent. The only request that changes the source's records.
    func postMigrationReceipt(_ exportId: String, receipt: Data) async throws -> MigrationExport {
        var req = try request("POST", "migration/exports/\(Self.moveId(exportId))/receipt", timeout: APIClient.slowTimeout)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try Self.moveDecode(try await moveRaw(req, body: receipt).ok(), "POST migration receipt")
    }

    /// Drops the export's staging files, nothing else.
    func dropMigrationExport(_ id: String) async throws {
        _ = try await moveRaw(request("DELETE", "migration/exports/\(Self.moveId(id))", timeout: APIClient.slowTimeout)).ok()
    }

    // MARK: Destination

    func migrationJobs() async throws -> [MigrationJob] { try await move("GET", "migration/jobs") }

    func migrationJob(_ id: String) async throws -> MigrationJob { try await move("GET", "migration/jobs/\(Self.moveId(id))") }

    /// The job with the bytes it came as: the receipt is relayed from them, so a field this app doesn't know survives.
    func migrationJobData(_ id: String) async throws -> Data {
        try await moveRaw(request("GET", "migration/jobs/\(Self.moveId(id))")).ok()
    }

    func createMigrationJob(_ body: MigrationJobRequest) async throws -> MigrationJob {
        try await move("POST", "migration/jobs", body: body, timeout: APIClient.slowTimeout)
    }

    enum MigrationJobAction: String { case start, retry, pause, cancel, assist }

    func migrationJob(_ id: String, _ action: MigrationJobAction) async throws -> MigrationJob {
        try await move("POST", "migration/jobs/\(Self.moveId(id))/\(action.rawValue)", timeout: APIClient.slowTimeout)
    }

    // MARK: Chunks

    /// What a chunk belongs to.
    enum MigrationItem: Hashable, Sendable {
        case manifest
        case blob(String)

        fileprivate func path() throws -> String {
            switch self {
            case .manifest: return "manifest"
            case .blob(let sha):
                guard MoveIds.isSha256(sha) else { throw MoveError.badId }
                return "blobs/\(sha)"
            }
        }
    }

    /// One raw chunk of an export, read no further than it may be long: `expected` is what is still missing.
    func migrationChunk(get item: MigrationItem, export: String, offset: Int64, expected: Int64) async throws -> Data {
        let limit = min(Self.migrationChunkBytes, expected)
        let req = try request("GET", "migration/exports/\(Self.moveId(export))/\(item.path())",
                          query: [URLQueryItem(name: "offset", value: String(offset))], timeout: Self.migrationChunkTimeout)
        do {
            let (bytes, response) = try await session.bytes(for: req, delegate: MoveTaskDelegate(self))
            let status = try moveStatus(response)
            let ok = (200..<300).contains(status)
            // An error's text is short; a chunk is never longer than asked for, whatever the server does.
            let cap = ok ? limit : 64 * 1024
            if ok, response.expectedContentLength > cap {
                bytes.task.cancel()
                throw MoveError.badChunk("The source sent a longer chunk than was expected.")
            }
            var data = Data()
            data.reserveCapacity(Int(cap))
            for try await byte in bytes {
                if Int64(data.count) == cap {
                    bytes.task.cancel()
                    if ok { throw MoveError.badChunk("The source sent a longer chunk than was expected.") }
                    break
                }
                data.append(byte)
            }
            guard ok else { throw APIError.http(status: status, body: String(decoding: data, as: UTF8.self)) }
            if data.isEmpty && limit > 0 { throw MoveError.badChunk("The source sent less than the scan said there was.") }
            return data
        } catch let error as URLError { throw moveFailure(error) }
    }

    /// Writes one raw chunk into a job. A wrong offset (409 with `stored`) is an answer too: where to go on from.
    func migrationChunk(put data: Data, _ item: MigrationItem, job: String, offset: Int64) async throws -> MigrationUpload {
        var req = try request("PUT", "migration/jobs/\(Self.moveId(job))/\(item.path())",
                          query: [URLQueryItem(name: "offset", value: String(offset))], timeout: Self.migrationChunkTimeout)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let answer = try await moveRaw(req, body: data)
        if answer.status == 409, let stored = try? JSONDecoder().decode(MigrationUpload.self, from: answer.data) { return stored }
        return try Self.moveDecode(try answer.ok(), "PUT migration chunk")
    }

    // MARK: Transport

    struct MoveAnswer {
        var status: Int
        var data: Data

        func ok() throws -> Data {
            guard (200..<300).contains(status) else { throw APIError.http(status: status, body: String(decoding: data, as: UTF8.self)) }
            return data
        }
    }

    private func moveRaw(_ req: URLRequest, body: Data? = nil) async throws -> MoveAnswer {
        if Self.readOnly && req.httpMethod != "GET" { throw MoveError.readOnly }
        do {
            let delegate = MoveTaskDelegate(self)
            let data: Data, response: URLResponse
            if let body { (data, response) = try await session.upload(for: req, from: body, delegate: delegate) }
            else { (data, response) = try await session.data(for: req, delegate: delegate) }
            return MoveAnswer(status: try moveStatus(response), data: data)
        } catch let error as URLError { throw moveFailure(error) }
    }

    private func move<T: Decodable>(_ method: String, _ path: String, body: Encodable? = nil,
                                    timeout: TimeInterval = APIClient.timeout) async throws -> T {
        return try Self.moveDecode(try await moveRaw(request(method, path, body: body, timeout: timeout)).ok(), "\(method) /\(path)")
    }

    /// The status, with a redirect and a refused token turned into errors of their own.
    private func moveStatus(_ response: URLResponse) throws -> Int {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if (300..<400).contains(http.statusCode) { throw MoveError.redirected }
        if http.statusCode == 401 {
            if isRemote { onUnauthorized?() }
            throw MoveError.unauthorized
        }
        return http.statusCode
    }

    /// A pin mismatch arrives as a cancelled request; a cancelled Swift task does too, and is told apart by the task.
    private func moveFailure(_ error: URLError) -> Error {
        if Task.isCancelled { return CancellationError() }
        return isRemote && ServerPairing.isPinFailure(error) ? MoveError.certificate : error
    }

    private static func moveDecode<T: Decodable>(_ data: Data, _ what: String) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) } catch let error as DecodingError {
            throw APIError.decoding(DecodeDiagnostics.describe(error, type: what))
        }
    }

    private static func moveId(_ id: String) throws -> String {
        guard MoveIds.isPathSafe(id) else { throw MoveError.badId }
        return id
    }
}

/// What a server may put in a path this Mac builds.
enum MoveIds {
    static func isPathSafe(_ id: String) -> Bool {
        !id.isEmpty && id.utf8.count <= 200 && id.contains { $0 != "." }
            && id.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || [45, 46, 58, 95].contains($0) }
    }

    static func isSha256(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }
}

/// Takes one member's bytes out of a JSON object untouched, so what is relayed is what was sent.
enum MoveJSON {
    static func member(_ name: String, of data: Data) -> Data? {
        // Only well-formed JSON is scanned, so the scan below can trust its brackets and strings.
        guard (try? JSONSerialization.jsonObject(with: data)) is [String: Any] else { return nil }
        let b = [UInt8](data)
        var depth = 0, i = 0, found: Data?
        while i < b.count {
            switch b[i] {
            case UInt8(ascii: "{"), UInt8(ascii: "["): depth += 1; i += 1
            case UInt8(ascii: "}"), UInt8(ascii: "]"): depth -= 1; i += 1
            case UInt8(ascii: "\""):
                let end = stringEnd(b, i)
                var next = end
                while next < b.count, isSpace(b[next]) { next += 1 }
                let key = depth == 1 && next < b.count && b[next] == UInt8(ascii: ":")
                    ? try? JSONDecoder().decode(String.self, from: Data(b[i..<end])) : nil
                if key == name {
                    // Two members of one name: which one counts is anyone's guess, so neither does.
                    if found != nil { return nil }
                    var start = next + 1
                    while start < b.count, isSpace(b[start]) { start += 1 }
                    let stop = valueEnd(b, start)
                    found = Data(b[start..<stop])
                    i = stop
                } else { i = end }
            default: i += 1
            }
        }
        return found
    }

    private static func isSpace(_ c: UInt8) -> Bool { c == 32 || c == 9 || c == 10 || c == 13 }

    /// Past the closing quote of the string starting at `i`.
    private static func stringEnd(_ b: [UInt8], _ i: Int) -> Int {
        var j = i + 1
        while j < b.count, b[j] != UInt8(ascii: "\"") { j += b[j] == UInt8(ascii: "\\") ? 2 : 1 }
        return min(j + 1, b.count)
    }

    /// Past the value starting at `i`.
    private static func valueEnd(_ b: [UInt8], _ i: Int) -> Int {
        var depth = 0, j = i
        while j < b.count {
            switch b[j] {
            case UInt8(ascii: "\""):
                j = stringEnd(b, j)
                if depth == 0 { return j }
                continue
            case UInt8(ascii: "{"), UInt8(ascii: "["): depth += 1
            case UInt8(ascii: "}"), UInt8(ascii: "]"):
                if depth == 0 { return j }
                depth -= 1
                if depth == 0 { return j + 1 }
            case UInt8(ascii: ","): if depth == 0 { return j }
            default: break
            }
            j += 1
        }
        return b.count
    }
}
