import Foundation

/// The phone's client for the Mac's LAN listener. Every request carries the device token (the listener answers 401
/// to anything without one); the session pins the Mac's certificate. Routes are the LAN allowlist in docs/API.md.
final class LanClient: @unchecked Sendable {
    enum Failure: LocalizedError {
        case http(Int, String)
        case unauthorized

        var errorDescription: String? {
            switch self {
            case .unauthorized: return "This phone is no longer paired (revoked or expired). Pair it again from the Mac."
            case .http(let status, let body): return status >= 400 && status < 500 && !body.isEmpty ? String(body.prefix(300)) : "HTTP \(status): \(body.prefix(200))"
            }
        }
    }

    let base: URL
    private let token: String?
    private let session: URLSession
    /// A second session for the event stream: no request timeout, so a quiet stream isn't cut.
    private let streamSession: URLSession
    private let pinning: PinningDelegate

    init(base: URL, fingerprint: String?, token: String?) {
        self.base = base
        self.token = token
        pinning = PinningDelegate(fingerprint: fingerprint)
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        session = URLSession(configuration: config, delegate: pinning, delegateQueue: nil)
        let streamConfig = URLSessionConfiguration.ephemeral
        streamConfig.timeoutIntervalForRequest = 60 * 60 * 24
        streamConfig.timeoutIntervalForResource = 60 * 60 * 24
        streamSession = URLSession(configuration: streamConfig, delegate: pinning, delegateQueue: nil)
    }

    convenience init(_ c: Connection) {
        self.init(base: c.url, fingerprint: c.fingerprint, token: c.token)
    }

    private func request(_ method: String, _ path: String, body: Encodable? = nil) -> URLRequest {
        var req = URLRequest(url: base.appendingPathComponent(path))
        req.httpMethod = method
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONEncoder().encode(Box(body))
        }
        return req
    }

    private func send<T: Decodable>(_ type: T.Type, _ method: String, _ path: String, body: Encodable? = nil) async throws -> T {
        let (data, response) = try await session.data(for: request(method, path, body: body))
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 401 && token != nil { throw Failure.unauthorized }
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"] ?? String(decoding: data, as: UTF8.self)
            throw Failure.http(http.statusCode, message)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    // MARK: Routes

    /// `POST /lan/pair`: the code from the Mac for a device token.
    func pair(code: String, deviceName: String) async throws -> LanPairResponse {
        try await send(LanPairResponse.self, "POST", "lan/pair", body: LanPairRequest(code: code, deviceName: deviceName))
    }

    func me() async throws -> LanMe { try await send(LanMe.self, "GET", "api/lan/me") }

    func state() async throws -> FleetState { try await send(FleetState.self, "GET", "api/state") }

    func workspaceAgent(_ workspaceId: String) async throws -> WorkspaceAgentContent {
        try await send(WorkspaceAgentContent.self, "GET", "api/workspaces/\(workspaceId)/agent")
    }

    func sendToWorkspaceAgent(_ workspaceId: String, text: String) async throws {
        _ = try await send(Ok.self, "POST", "api/workspaces/\(workspaceId)/agent/messages", body: ["text": text])
    }

    func plan(_ orchestratorId: String) async throws -> ProjectPlan {
        try await send(ProjectPlan.self, "GET", "api/orchestrators/\(orchestratorId)/plan")
    }

    // Plan artifacts: read, approve, request changes. The other review actions are Mac-only (not in the LAN allowlist).

    func artifacts(_ workspaceId: String) async throws -> [Artifact] {
        try await send(DefaultEmpty<Artifact>.self, "GET", "api/workspaces/\(workspaceId)/artifacts").wrappedValue
    }

    func artifact(_ id: String) async throws -> ArtifactContent {
        try await send(ArtifactContent.self, "GET", "api/artifacts/\(id)")
    }

    func approveArtifact(_ id: String, comment: String?) async throws -> ArtifactReviewResult {
        try await send(ArtifactReviewResult.self, "POST", "api/artifacts/\(id)/approve", body: ArtifactReviewRequest(comment: comment))
    }

    func requestArtifactChanges(_ id: String, comment: String) async throws -> ArtifactReviewResult {
        try await send(ArtifactReviewResult.self, "POST", "api/artifacts/\(id)/request-changes", body: ArtifactReviewRequest(comment: comment))
    }

    /// `GET /api/workspaces/known`: repos that had a Workspace and aren't open now.
    func knownWorkspaces() async throws -> KnownWorkspaces { try await send(KnownWorkspaces.self, "GET", "api/workspaces/known") }

    /// `POST /api/workspaces`: opens a Workspace on an existing git repo inside the Mac user's home. The Mac checks the
    /// path; nothing is cloned or created.
    func openWorkspace(root: String) async throws -> OpenWorkspaceResult {
        try await send(OpenWorkspaceResult.self, "POST", "api/workspaces", body: OpenWorkspaceRequest(root: root))
    }

    /// Raw bytes from the Mac (an image, e.g. a project logo): `url` is absolute or a path on `base`. The token is only
    /// sent to the Mac's own address; anything else is refused rather than fetched without the pin.
    func data(_ url: URL) async throws -> Data {
        let target = url.host == nil ? URL(string: url.relativeString, relativeTo: base)!.absoluteURL : url
        guard target.scheme == base.scheme, target.host == base.host, target.port == base.port else {
            throw Failure.http(0, "not the paired Mac")
        }
        var req = URLRequest(url: target)
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw http.statusCode == 401 && token != nil ? Failure.unauthorized : Failure.http(http.statusCode, "")
        }
        return data
    }

    /// `GET /api/events`: Server-Sent Events, one decoded `ServerEvent` per `data:` line. Ends when the stream does.
    func events() -> AsyncThrowingStream<ServerEvent, Error> {
        let req = request("GET", "api/events")
        let session = streamSession
        let hasToken = token != nil
        let pinning = pinning
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await session.bytes(for: req, delegate: pinning)
                    if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                        throw http.statusCode == 401 && hasToken ? Failure.unauthorized : Failure.http(http.statusCode, "")
                    }
                    for try await line in bytes.lines where line.hasPrefix("data:") {
                        let json = Data(line.dropFirst(5).utf8)
                        if let ev = try? JSONDecoder().decode(ServerEvent.self, from: json) { continuation.yield(ev) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private struct Ok: Decodable {}

    private struct Box: Encodable {
        let value: Encodable
        init(_ value: Encodable) { self.value = value }
        func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
    }
}
