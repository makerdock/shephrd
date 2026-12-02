import CryptoKit
import Foundation
@testable import Shephrd

/// Two fake servers for the relay: a `URLProtocol` on the test's own session, keyed by host. Nothing leaves the process.
final class FakeMove: @unchecked Sendable {
    struct Seen: Equatable { var host: String; var method: String; var path: String; var offset: Int64?; var token: String?; var bytes: Int
        /// `PUT jobs/job-1/manifest@0`, without the route's prefix.
        var line: String { "\(host == FakeMove.source ? "src" : host == FakeMove.destination ? "dst" : host) \(method) \(path.replacingOccurrences(of: "/api/migration/", with: "").replacingOccurrences(of: "/api/", with: ""))" + (offset.map { "@\($0)" } ?? "") }
    }
    struct Answer { var status = 200; var body = Data(); var redirect: URL?; var error: URLError? }

    static let source = "source.test", destination = "destination.test"
    static let sourceId = "server-source", destinationId = "server-destination"
    nonisolated(unsafe) static var current: FakeMove?
    static let lock = NSRecursiveLock()

    var seen: [Seen] = []
    /// Answers before the servers do; nil lets them answer.
    var intercept: ((Seen, Data) -> Answer?)?
    var sourceServerId = FakeMove.sourceId, destinationServerId = FakeMove.destinationId

    // The source.
    var manifest: Data
    var blobs: [String: Data] = [:]
    var exports: [[String: Any]]
    var recheckState = "ready"
    var receiptState = "moved"
    var posted: [Data] = []

    // The destination.
    var job: [String: Any]?
    var storedManifest = Data()
    var storedBlobs: [String: Data] = [:]
    /// What the job does once started, one state per look.
    var script: [[String: Any]] = [["state": "running", "step": "clone"], ["state": "running", "step": "verify"], ["state": "done", "step": "receipt"]]
    var receiptEdit: ((inout [String: Any]) -> Void)?
    var free: Int64 = 500_000_000_000

    static func sha(_ d: Data) -> String { SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined() }
    static let repo: [String: Any] = ["key": "github.com/acme/app", "owner": "acme", "repo": "app"]
    static let estimate: [String: Any] = ["sourceUsageBytes": 1, "blobBytes": 1, "stagingBytes": 1, "cloneBytes": 1, "worktreeBytes": 1, "headroomBytes": 1, "requiredBytes": 1000]

    init(blobs datas: [Data] = [Data("one".utf8), Data("two two".utf8)], head: (inout [String: Any]) -> Void = { _ in }) {
        for d in datas { blobs[Self.sha(d)] = d }
        var m: [String: Any] = [
            "format": "shephrd-migration", "version": 1, "exportId": "exp1", "createdAt": 1, "source": ["serverId": Self.sourceId, "name": "src"], "repo": Self.repo,
            "workspace": ["id": "w1", "name": "app", "archived": false], "records": [["table": "requests", "rows": []]],
            "blobs": datas.map { ["sha256": Self.sha($0), "bytes": $0.count, "kind": "artifact", "path": "a/b"] as [String: Any] },
            "exclusions": [["what": "transcripts", "count": 2, "reason": "they stay"]],
        ]
        head(&m)
        manifest = try! JSONSerialization.data(withJSONObject: m, options: .sortedKeys)
        exports = [["exportId": "exp1", "workspaceId": "w1", "name": "app", "repo": Self.repo, "state": "ready", "blockers": [], "manifestSha256": Self.sha(manifest),
                    "manifestBytes": manifest.count, "blobCount": datas.count, "estimate": Self.estimate, "createdAt": 1, "updatedAt": 1]]
    }

    var export: MigrationExport { try! JSONDecoder().decode(MigrationExport.self, from: JSONSerialization.data(withJSONObject: exports[0])) }
    var lines: [String] { Self.lock.withLock { seen.map(\.line) } }
    /// Requests that aren't reads.
    var writes: [String] { Self.lock.withLock { seen.filter { $0.method != "GET" }.map(\.line) } }

    func makeJob() -> [String: Any] {
        ["id": "job1", "exportId": "exp1", "name": "app", "repo": Self.repo, "state": "waiting", "step": "transfer", "done": [], "estimate": Self.estimate,
         "blobsStored": [], "renamedBranches": [], "createdAt": 1, "updatedAt": 1]
    }

    private func receipt() -> [String: Any] {
        var r: [String: Any] = ["exportId": "exp1", "manifestSha256": Self.sha(manifest), "destination": ["serverId": destinationServerId, "name": "dst"], "workspaceId": "w9",
                                "counts": ["requests": 0], "blobs": blobs.count, "heads": ["main": "abc"], "verifiedAt": 5, "fromTheFuture": ["kept": true]]
        receiptEdit?(&r)
        return r
    }

    private func json(_ o: Any, _ status: Int = 200) -> Answer { Answer(status: status, body: try! JSONSerialization.data(withJSONObject: o, options: .sortedKeys)) }

    func answer(_ s: Seen, _ body: Data) -> Answer {
        if let a = intercept?(s, body) { return a }
        let path = s.path.replacingOccurrences(of: "/api/", with: "")
        if path == "server" {
            let id = s.host == Self.source ? sourceServerId : destinationServerId
            return json(["id": id, "name": id, "hostname": id, "os": "linux", "version": "1"])
        }
        let p = path.split(separator: "/").map(String.init)
        guard p.first == "migration" else { return json(["error": "not here"], 404) }
        return s.host == Self.source ? source(s, Array(p.dropFirst()), body) : destination(s, Array(p.dropFirst()), body)
    }

    private func source(_ s: Seen, _ p: [String], _ body: Data) -> Answer {
        switch (s.method, p.count, p.first ?? "", p.last ?? "") {
        case ("GET", 1, "inventory", _):
            return json(["at": 1, "projects": [["workspaceId": "w1", "name": "app", "archived": false, "repo": Self.repo, "counts": [:] as [String: Int], "openOrchestrators": 1,
                                                "archivedItems": 0, "pendingDecisions": 0, "exclusions": [], "blockers": []] as [String: Any]]])
        case ("GET", 1, "exports", _), ("POST", 1, "exports", _): return json(exports)
        case ("GET", 2, "exports", _): return json(exports[0])
        case ("POST", 3, _, "recheck"):
            exports[0]["state"] = recheckState
            if recheckState == "failed" { exports[0]["error"] = "The project changed since it was scanned. Scan it again." }
            return json(exports[0])
        case ("POST", 3, _, "receipt"):
            posted.append(body)
            if receiptState == "refused" { return json(["error": "records changed here"], 409) }
            exports[0]["state"] = receiptState
            return json(exports[0])
        case ("DELETE", 2, _, _): return Answer(status: 204)
        case ("GET", 3, _, "manifest"): return chunk(manifest, s.offset ?? 0)
        case ("GET", 4, _, let sha): return blobs[sha].map { chunk($0, s.offset ?? 0) } ?? json(["error": "no blob"], 404)
        default: return json(["error": "source: \(s.line)"], 404)
        }
    }

    private func chunk(_ d: Data, _ offset: Int64) -> Answer {
        guard offset < d.count else { return Answer(status: 416) }
        return Answer(body: d.subdata(in: Int(offset)..<min(d.count, Int(offset) + Int(APIClient.migrationChunkBytes))))
    }

    private func destination(_ s: Seen, _ p: [String], _ body: Data) -> Answer {
        switch (s.method, p.count, p.first ?? "", p.last ?? "") {
        case ("GET", 1, "storage", _): return json(["path": "/d", "freeBytes": free, "totalBytes": 1_000_000_000_000])
        case ("GET", 1, "jobs", _): return json(job.map { [$0] } ?? [])
        case ("POST", 1, "jobs", _):
            if job == nil { job = makeJob() }
            return json(job!, 202)
        case ("GET", 2, "jobs", _):
            if job?["state"] as? String == "running", !script.isEmpty { advance() }
            return json(job!)
        case ("POST", 3, _, "start"): advance(); return json(job!)
        case ("POST", 3, _, "cancel"): job!["state"] = "cancelled"; return json(job!)
        case ("POST", 3, _, "pause"): job!["state"] = "paused"; return json(job!)
        case ("POST", 3, _, "retry"): job!["state"] = "waiting"; job!["problem"] = nil; return json(job!)
        case ("PUT", 3, _, "manifest"):
            let (a, d) = store(storedManifest, body, s.offset ?? 0, manifest.count)
            storedManifest = d
            return a
        case ("PUT", 4, _, let sha):
            guard let whole = blobs[sha] else { return json(["error": "unknown blob"], 404) }
            let (a, d) = store(storedBlobs[sha] ?? Data(), body, s.offset ?? 0, whole.count)
            storedBlobs[sha] = d
            if d.count == whole.count, var have = job!["blobsStored"] as? [String], !have.contains(sha) { have.append(sha); job!["blobsStored"] = have }
            return a
        default: return json(["error": "destination: \(s.line)"], 404)
        }
    }

    private func store(_ have: Data, _ body: Data, _ offset: Int64, _ total: Int) -> (Answer, Data) {
        guard offset == have.count else { return (json(["error": "wrong offset", "stored": have.count, "complete": have.count == total], 409), have) }
        let d = have + body
        return (json(["stored": d.count, "complete": d.count == total]), d)
    }

    private func advance() {
        guard !script.isEmpty else { return }
        for (k, v) in script.removeFirst() { job![k] = v }
        if job!["state"] as? String == "done", job!["receipt"] == nil { job!["receipt"] = receipt() }
    }

    // MARK: Clients

    func client(_ host: String, token: String? = nil, unauthorized: (@Sendable () -> Void)? = nil) -> APIClient {
        Self.lock.withLock { Self.current = self }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeMoveProtocol.self]
        var api = APIClient(baseURL: URL(string: "https://\(host)/api")!, token: token ?? "token-\(host)", fingerprint: nil, isRemote: true,
                            session: URLSession(configuration: config))
        api.onUnauthorized = unauthorized
        return api
    }
}

final class FakeMoveProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 65_536)
            while true {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                body.append(contentsOf: buffer[0..<n])
            }
            stream.close()
        }
        let url = request.url!
        let offset = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "offset" }?.value.flatMap { Int64($0) }
        let seen = FakeMove.Seen(host: url.host!, method: request.httpMethod!, path: url.path, offset: offset,
                                 token: request.value(forHTTPHeaderField: "Authorization"), bytes: body.count)
        let answer = FakeMove.lock.withLock { () -> FakeMove.Answer in
            guard let fake = FakeMove.current else { return FakeMove.Answer(error: URLError(.notConnectedToInternet)) }
            fake.seen.append(seen)
            return fake.answer(seen, body)
        }
        if let error = answer.error { client?.urlProtocol(self, didFailWithError: error); return }
        let headers = answer.redirect.map { ["Location": $0.absoluteString] } ?? ["Content-Type": "application/json"]
        let response = HTTPURLResponse(url: url, statusCode: answer.redirect == nil ? answer.status : 302, httpVersion: "HTTP/1.1", headerFields: headers)!
        if let to = answer.redirect { client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: to), redirectResponse: response) }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }
}
