import Foundation

/// Thin async/await client over the Shephrd HTTP API (docs/API.md).
/// Every non-GET request carries `X-Shephrd: 1`, which the server's guard requires on writes.
///
/// One client per server connection (`ServerConnection`, `Store/Connections.swift`): "This Mac" is
/// `http://127.0.0.1:4848/api` with no token; a remote server is its LAN listener's `<url>/api`, every request carries
/// `Authorization: Bearer <token>`, and the session pins the listener's certificate (`PinningDelegate`, `Pinning.swift`).
/// No request sets `Origin` (the LAN listener refuses one), and `Host` is the URL's own host.
struct APIClient: Sendable {
    /// `http://127.0.0.1:4848/api`, or `SHEPHRD_URL` (e.g. `http://127.0.0.1:4900/api`) when set.
    static var defaultBaseURL: URL {
        if let raw = ProcessInfo.processInfo.environment["SHEPHRD_URL"], let url = URL(string: raw) { return url }
        let port = ProcessInfo.processInfo.environment["SHEPHRD_PORT"] ?? "4848"
        return URL(string: "http://127.0.0.1:\(port)/api")!
    }

    var baseURL: URL = APIClient.defaultBaseURL
    var session: URLSession = .shared
    /// The device token for a remote server (`Authorization: Bearer`); nil for This Mac.
    var token: String?
    /// The remote listener's certificate SHA-256 (hex) that `session` pins; `EventStream` builds its session with it too.
    var fingerprint: String?
    /// The connection is a remote server: its session always pins (an `https` URL without a fingerprint is refused).
    var isRemote = false
    /// Called when a remote server answers 401 (the token expired or was revoked), so the store can mark the connection
    /// "needs re-pairing" instead of retrying.
    var onUnauthorized: (@Sendable () -> Void)?

    init() {}

    /// A client for one server. `session` nil builds one: pinned for a remote server, a plain one for This Mac.
    init(baseURL: URL, token: String?, fingerprint: String?, isRemote: Bool, session: URLSession? = nil) {
        self.baseURL = baseURL
        self.token = token
        self.fingerprint = fingerprint
        self.isRemote = isRemote
        self.session = session ?? APIClient.makeSession(fingerprint: fingerprint, pinned: isRemote, configuration: .default)
    }

    /// A session for a server: with `pinned`, it accepts only the certificate whose SHA-256 is `fingerprint` (none at
    /// all when it is nil, so plain HTTP still works and any TLS is refused).
    static func makeSession(fingerprint: String?, pinned: Bool, configuration: URLSessionConfiguration) -> URLSession {
        guard pinned else { return URLSession(configuration: configuration) }
        return URLSession(configuration: configuration, delegate: PinningDelegate(fingerprint: fingerprint), delegateQueue: nil)
    }

    /// Adds the bearer token (remote servers only).
    func authorize(_ req: inout URLRequest) {
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    }

    /// `url` is on this client's server (same scheme, host and port), so it gets the token and the pinned session.
    func isSameOrigin(_ url: URL) -> Bool {
        url.scheme?.lowercased() == baseURL.scheme?.lowercased() && url.host?.lowercased() == baseURL.host?.lowercased()
            && (url.port ?? Self.defaultPort(url.scheme)) == (baseURL.port ?? Self.defaultPort(baseURL.scheme))
    }

    private static func defaultPort(_ scheme: String?) -> Int { scheme?.lowercased() == "https" ? 443 : 80 }

    /// A GET of any URL: one on this server goes through the API session with the token; anything else (`https://`
    /// media on the web) through the shared session, never with the token.
    func fetch(_ url: URL, timeout: TimeInterval = APIClient.slowTimeout) async throws -> (Data, HTTPURLResponse) {
        var req = URLRequest(url: url)
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalCacheData
        let mine = isSameOrigin(url)
        if mine { authorize(&req) }
        let (data, response) = try await (mine ? session : .shared).data(for: req)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if mine && http.statusCode == 401 && isRemote { onUnauthorized?() }
        return (data, http)
    }

    enum APIError: LocalizedError {
        case http(status: Int, body: String)
        case decoding(String)

        var errorDescription: String? {
            switch self {
            case .http(let status, let body): return Self.plainMessage(status: status, body: body)
            case .decoding(let message): return "Couldn't read the server's reply: \(message)"
            }
        }

        /// What a failed request says to a person: the server's own `{error}` text when it sent one (written to be
        /// read), else a plain sentence for the status. Never the raw status and JSON: with a window per server, a
        /// call an older or unreachable server can't answer is more likely, and "HTTP 404: {…}" helps nobody.
        static func plainMessage(status: Int, body: String) -> String {
            if let data = body.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let message = (obj["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty {
                return message.prefix(1).uppercased() + message.dropFirst()
            }
            switch status {
            case 401, 403: return "The server refused this request."
            case 404: return "The server doesn't have that. It may be on an older version than this app."
            case 408, 504: return "The server took too long to answer. Try again."
            case 409: return "That changed on the server in the meantime. Try again."
            case 413: return "That's too large for the server."
            case 429: return "The server is busy. Try again in a moment."
            case 500...599: return "The server ran into a problem. Try again in a moment."
            default: return "The request didn't go through (error \(status))."
            }
        }
    }

    // MARK: Requests

    /// Default request timeout. Starting an agent (`/workspace-agent`, `/tabs`) gets `slowTimeout`: the server answers
    /// once herdr reports the agent up, which can take tens of seconds.
    static let timeout: TimeInterval = 15
    static let slowTimeout: TimeInterval = 60

    func request(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Encodable? = nil,
                 timeout: TimeInterval = APIClient.timeout) -> URLRequest {
        var components = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty {
            components.queryItems = query
            // `queryItems` leaves "+" as it is, which the server reads as a space (a search for "C++").
            components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        var req = URLRequest(url: components.url!)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if method != "GET" && method != "HEAD" { req.setValue("1", forHTTPHeaderField: "X-Shephrd") }
        // The server logs a failed call under this id (and every line it writes while serving it): Dev mode's Requests tab.
        req.setValue(DevTrace.newRequestId(), forHTTPHeaderField: "X-Request-Id")
        authorize(&req)
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONEncoder().encode(AnyEncodable(body))
        }
        return req
    }

    /// `GET /prs?url=…`: PR status from the server's cached `gh pr view` (the Needs-you feed's own source).
    func prs(_ urls: [String]) async throws -> [AttentionPr] {
        try await send(DefaultEmpty<AttentionPr>.self, "GET", "prs", query: urls.map { URLQueryItem(name: "url", value: $0) }).wrappedValue
    }

    func send<T: Decodable>(_ type: T.Type, _ method: String, _ path: String, query: [URLQueryItem] = [], body: Encodable? = nil,
                            timeout: TimeInterval = APIClient.timeout) async throws -> T {
        let data = try await raw(method, path, query: query, body: body, timeout: timeout)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch let error as DecodingError {
            // Keep the DecodingError (it carries the keyPath); the store logs it with the route.
            throw APIError.decoding(DecodeDiagnostics.describe(error, type: "\(method) /\(path)"))
        }
    }

    /// Off-screen renders against a live server (`--render-server-windows --read-only`): every request but a GET is
    /// dropped before it is sent (as a cancelled request, which no toast reports), so the run can't change the server.
    nonisolated(unsafe) static var readOnly = false

    @discardableResult
    func raw(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Encodable? = nil,
             timeout: TimeInterval = APIClient.timeout) async throws -> Data {
        if Self.readOnly && method.uppercased() != "GET" {
            NSLog("[shephrd] read-only: dropped %@ %@", method, path)
            throw URLError(.cancelled)
        }
        let req = request(method, path, query: query, body: body, timeout: timeout)
        let id = req.value(forHTTPHeaderField: "X-Request-Id") ?? ""
        let started = Date()
        let ms = { Date().timeIntervalSince(started) * 1000 }
        let result: (Data, URLResponse)
        do {
            result = try await session.data(for: req)
        } catch {
            // A cancelled call is the app's own doing (a switch, a view going away), not a failure.
            if (error as? URLError)?.code != .cancelled {
                DevTrace.record(id: id, method: method, path: "/" + path, status: nil, ms: ms(), error: error.localizedDescription)
            }
            throw error
        }
        let (data, response) = result
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            DevTrace.record(id: id, method: method, path: "/" + path, status: http.statusCode, ms: ms(), error: Self.serverReason(data))
            if http.statusCode == 401 && isRemote { onUnauthorized?() }
            throw APIError.http(status: http.statusCode, body: String(data: data, encoding: .utf8) ?? "")
        }
        DevTrace.record(id: id, method: method, path: "/" + path, status: (response as? HTTPURLResponse)?.statusCode ?? 200, ms: ms(), error: nil)
        return data
    }

    /// The `{error}` text of a failed answer, for Dev mode (never the rest of the body).
    private static func serverReason(_ data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let e = obj["error"] as? String else { return nil }
        return String(e.prefix(200))
    }

    // MARK: Live state

    func state() async throws -> FleetState { try await send(FleetState.self, "GET", "state") }

    /// `GET /dev/logs`: the server's log after `since` (a `seq`), read-only and redacted there. Localhost, or a full-scope
    /// device; a paired phone gets 404. Nothing newer than `since` when it is nil asks for the newest `limit`.
    func devLogs(since: Int?, level: DevLogLevel?, q: String, requestId: String?, limit: Int = 500) async throws -> DevLogPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let since { query.append(URLQueryItem(name: "since", value: String(since))) }
        if let level { query.append(URLQueryItem(name: "level", value: level.rawValue)) }
        if !q.isEmpty { query.append(URLQueryItem(name: "q", value: q)) }
        if let requestId, !requestId.isEmpty { query.append(URLQueryItem(name: "requestId", value: requestId)) }
        return try await send(DevLogPage.self, "GET", "dev/logs", query: query)
    }

    /// `GET /server`: which server this is, and what it works with.
    func serverInfo() async throws -> ServerInfo { try await send(ServerInfo.self, "GET", "server") }

    // MARK: Settings (docs/API.md "The primary harness"; Settings → General)

    /// `GET /api/settings`: the primary harness — the `TabAgentKind` a new agent starts on per level when the caller
    /// didn't pick one (`HarnessSettings`).
    func harnessSettings() async throws -> HarnessSettings { try await send(HarnessSettings.self, "GET", "settings") }

    /// `PUT /api/settings`: set the primary harness (the server takes either field alone); answers the whole stored object.
    func setHarnessSettings(_ settings: HarnessSettings) async throws -> HarnessSettings {
        try await send(HarnessSettings.self, "PUT", "settings", body: settings)
    }

    // MARK: Agents

    func content(paneId: String) async throws -> ChannelContent {
        try await send(ChannelContent.self, "GET", "agents/\(paneId)/content")
    }

    /// One page of a pane's chat: the newest `limit` messages before `before` (the newest overall without it).
    /// A closed Session's pane is `closed:<id>`: its transcript, read-only, from `GET /closed-sessions/:id/content`.
    func content(paneId: String, limit: Int, before: String?) async throws -> (ChannelContent, TranscriptPage?, offline: Bool) {
        let path = AppStore.closedSessionId(ofPane: paneId).map { "closed-sessions/\($0)/content" } ?? "agents/\(paneId)/content"
        let data = try await raw("GET", path, query: Self.pageQuery(limit: limit, before: before))
        do {
            let content = try JSONDecoder().decode(ChannelContent.self, from: data)
            let paged = try? JSONDecoder().decode(PagedContent.self, from: data)
            return (content, paged?.page, paged?.offline == true)
        } catch let error as DecodingError {
            throw APIError.decoding(DecodeDiagnostics.describe(error, type: "GET /\(path)"))
        }
    }

    /// Names for the chat's Session rows: records by tab id or closed-session id (`GET /session-records`); unknown ids are absent.
    func sessionRecords(ids: [String]) async throws -> [String: SessionRecord] {
        try await send(SessionRecord.Reply.self, "GET", "session-records", query: [URLQueryItem(name: "ids", value: ids.joined(separator: ","))]).records
    }

    static func pageQuery(limit: Int, before: String?) -> [URLQueryItem] {
        [URLQueryItem(name: "limit", value: String(limit))] + (before.map { [URLQueryItem(name: "before", value: $0)] } ?? [])
    }

    /// The pane's raw screen (`{text}`), for the "Show screen" disclosure.
    func screen(paneId: String, lines: Int = 80) async throws -> String {
        struct Screen: Decodable { var text: String? }
        return try await send(Screen.self, "GET", "agents/\(paneId)/screen", query: [URLQueryItem(name: "lines", value: String(lines))]).text ?? ""
    }

    /// `GET /stats/transcripts`: how chats were read since the server started. Only the fallbacks are decoded.
    func transcriptFallbacks() async throws -> TranscriptFallbacks {
        struct Stats: Decodable { var fallbacks: TranscriptFallbacks }
        return try await send(Stats.self, "GET", "stats/transcripts").fallbacks
    }

    func panePrompt(paneId: String) async throws -> PanePrompt {
        try await send(PanePrompt.self, "GET", "agents/\(paneId)/prompt")
    }

    /// `clientId`: the message's own id, the same on Retry; the server doesn't type a repeat twice. True when it had it already.
    @discardableResult
    func prompt(paneId: String, text: String, clientId: String? = nil, chips: [CanvasChip] = []) async throws -> Bool {
        let data = try await raw("POST", "agents/\(paneId)/prompt", body: WorkspaceAgentMessageRequest(text: text, attachments: nil, clientId: clientId, canvasChips: chips.isEmpty ? nil : chips))
        return (try? JSONDecoder().decode(MessageSendResult.self, from: data))?.duplicate == true
    }

    /// Answers a blocked agent's prompt by option (`optionIndex`, 0-based) or free text. `expect` is the question the app
    /// showed; the server answers 409 (`APIError.http(409, …)`) when the screen now shows something else.
    func answerPrompt(paneId: String, optionIndex: Int? = nil, text: String? = nil, expect: String?) async throws {
        try await raw("POST", "agents/\(paneId)/prompt/answer", body: PromptAnswer(optionIndex: optionIndex, text: text, expect: expect))
    }

    /// Answers a hook-captured prompt (`POST /prompts/:id/answer`). Returns once the Session's hook took it; 409 when it
    /// is no longer waiting (answered in the terminal, timed out), 400 for an answer that doesn't fit.
    func answerPendingPrompt(id: String, answer: PendingPromptAnswer) async throws {
        try await raw("POST", "prompts/\(id)/answer", body: answer)
    }

    /// Saves (or cancels) an agent's `request_secret` (`POST /secrets/:id/answer`): the value goes into the env file the
    /// request names. 409 when it is no longer waiting, 400 for a bad value, 403 when the file stopped being safe.
    func answerSecret(id: String, answer: SecretAnswer) async throws {
        try await raw("POST", "secrets/\(id)/answer", body: answer)
    }

    /// Uploads the file a `file` secret card asked for (`POST /secrets/:id/file?filename=`): raw bytes, at most the card's
    /// `maxBytes`. The server stores it at mode 600 and the agent only hears the path. 400 a wrong type, 413 too big, 409 not waiting.
    func answerSecretFile(id: String, filename: String, data: Data) async throws {
        var req = request("POST", "secrets/\(id)/file", query: [URLQueryItem(name: "filename", value: filename)])
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 60
        let (body, response) = try await session.upload(for: req, from: data)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 401 && isRemote { onUnauthorized?() }
            throw APIError.http(status: http.statusCode, body: String(data: body, encoding: .utf8) ?? "")
        }
    }

    /// Raw keys only (an "Esc" or "Interrupt" control); prompt cards answer through `answerPrompt`.
    func keys(paneId: String, keys: [String]) async throws {
        try await raw("POST", "agents/\(paneId)/keys", body: ["keys": keys])
    }

    func focus(paneId: String) async throws {
        try await raw("POST", "agents/\(paneId)/focus")
    }

    // MARK: Workspaces and Projects

    /// `kind` nil: the server's configured `orchestrator` primary harness runs the Project.
    /// `cloud`: an Instabox Session (the server refuses it with a plain `{error}` when Instabox is off or the repo can't run in a box).
    func newProject(workspaceId: String, kind: TabAgentKind? = nil, prompt: String, cloud: Bool = false) async throws -> NewTabResult {
        try await send(NewTabResult.self, "POST", "workspaces/\(workspaceId)/tabs", body: NewTabRequest(kind: kind?.rawValue, prompt: prompt, runner: cloud ? "cloud" : nil),
                 timeout: APIClient.slowTimeout)
    }

    func workers(orchestratorId: String) async throws -> [WorkerContent] {
        try await send([WorkerContent].self, "GET", "orchestrators/\(orchestratorId)/workers")
    }

    // MARK: Calendar

    func meetings(from: Date, to: Date) async throws -> [Meeting] {
        try await send([Meeting].self, "GET", "meetings", query: [
            URLQueryItem(name: "from", value: String(Int(from.timeIntervalSince1970 * 1000))),
            URLQueryItem(name: "to", value: String(Int(to.timeIntervalSince1970 * 1000))),
        ])
    }

    func bookMeeting(_ req: NewMeetingRequest) async throws -> Meeting {
        try await send(Meeting.self, "POST", "meetings", body: req)
    }

    func startMeeting(id: String) async throws -> Alignment? {
        let data = try await raw("POST", "meetings/\(id)/start")
        return try? JSONDecoder().decode(Alignment.self, from: data)
    }

    // MARK: Alignments

    func startAlignment(orchestratorId: String, topic: String, meetingId: String?) async throws -> Alignment {
        try await send(Alignment.self, "POST", "alignments", body: StartAlignment(orchestratorId: orchestratorId, topic: topic, meetingId: meetingId))
    }

    func latestAlignments(orchestratorId: String) async throws -> [Alignment] {
        let data = try await raw("GET", "alignments", query: [URLQueryItem(name: "orchestratorId", value: orchestratorId)])
        // The route is documented as "the latest Alignment per Orchestrator": accept one object or a list.
        if let list = try? JSONDecoder().decode([Alignment].self, from: data) { return list }
        if let one = try? JSONDecoder().decode(Alignment.self, from: data) { return [one] }
        return []
    }

    func answer(alignmentId: String, questionId: String, answer: String) async throws {
        try await raw("POST", "alignments/\(alignmentId)/answer", body: ["questionId": questionId, "answer": answer])
    }

    /// `pause`, `resume` or `end`.
    func alignment(_ alignmentId: String, action: String) async throws {
        try await raw("POST", "alignments/\(alignmentId)/\(action)")
    }

    // MARK: Workspace agent playbook

    /// `GET /playbook?workspaceId=`: the global playbook, this Workspace's override, the effective text and history.
    /// nil asks for the global playbook alone.
    func playbook(workspaceId: String?) async throws -> PlaybookView {
        try await send(PlaybookView.self, "GET", "playbook", query: workspaceId.map { [URLQueryItem(name: "workspaceId", value: $0)] } ?? [])
    }

    /// `PUT /playbook`: one edit. 400/404 come back as `APIError.http` with the server's `{error}` body.
    func editPlaybook(_ edit: PlaybookEdit) async throws -> PlaybookEditResult {
        try await send(PlaybookEditResult.self, "PUT", "playbook", body: edit)
    }

    /// `POST /playbook/undo`: reverts one change; the returned view is for `workspaceId`. 409 when it's stale.
    func undoPlaybook(changeId: String, workspaceId: String?) async throws -> PlaybookEditResult {
        try await send(PlaybookEditResult.self, "POST", "playbook/undo", body: PlaybookUndo(changeId: changeId, workspaceId: workspaceId))
    }

    // MARK: Public artifact host (docs/API.md "Public artifact host")

    func publicHostStatus() async throws -> PublicHostStatus { try await send(PublicHostStatus.self, "GET", "public-host") }

    /// `PUT /public-host`: turns the host on or off (persisted), or makes a new viewer password.
    func updatePublicHost(_ update: PublicHostUpdate) async throws -> PublicHostStatus {
        try await send(PublicHostStatus.self, "PUT", "public-host", body: update, timeout: APIClient.slowTimeout)
    }

    // MARK: Phone access (LAN listener, docs/API.md "Phone access (LAN)")

    func lanStatus() async throws -> LanStatus { try await send(LanStatus.self, "GET", "lan") }

    /// `PUT /lan`: turns the LAN listener on or off (persisted on the server).
    func setLan(enabled: Bool) async throws -> LanStatus {
        try await send(LanStatus.self, "PUT", "lan", body: LanSettingsRequest(enabled: enabled), timeout: APIClient.slowTimeout)
    }

    /// `POST /lan/pairing`: a fresh pairing code (the old one stops working). 409 while the listener is off.
    func startLanPairing() async throws -> LanStatus { try await send(LanStatus.self, "POST", "lan/pairing") }

    /// A full-scope code (`shephrd://pair`), for another Mac to connect as a client (`MacMode.client`). The server opens
    /// one only for localhost or an already-paired full-scope device.
    func startMacPairing() async throws -> LanStatus {
        try await send(LanStatus.self, "POST", "lan/pairing", body: LanPairingRequest(scope: LanScope.full))
    }

    func cancelLanPairing() async throws -> LanStatus { try await send(LanStatus.self, "DELETE", "lan/pairing") }

    func revokeLanDevice(_ id: String) async throws -> LanStatus { try await send(LanStatus.self, "POST", "lan/devices/\(id)/revoke") }

    // MARK: Keys & secrets (docs/API.md "Keys & secrets"). A value goes to the server once and never comes back.

    func keys() async throws -> KeysStatus { try await send(KeysStatus.self, "GET", "keys", timeout: APIClient.slowTimeout) }

    /// `PUT /keys/:id`: set or replace; write-only.
    func setKey(_ id: String, value: String) async throws -> KeysStatus {
        try await send(KeysStatus.self, "PUT", "keys/\(Self.segment(id))", body: KeySetRequest(value: value), timeout: APIClient.slowTimeout)
    }

    /// `DELETE /keys/:id`: remove it on the server (the line, the settings field, the CLI sign-in). The provider keeps it.
    func removeKey(_ id: String) async throws -> KeysStatus { try await send(KeysStatus.self, "DELETE", "keys/\(Self.segment(id))") }

    /// `POST /keys/:id/revoke {confirm: true}`: revoke at the provider (Instabox logout, an Instabox Secret).
    func revokeKey(_ id: String) async throws -> KeysStatus {
        try await send(KeysStatus.self, "POST", "keys/\(Self.segment(id))/revoke", body: KeyRevokeRequest(), timeout: APIClient.slowTimeout)
    }

    private static func segment(_ id: String) -> String { id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) ?? id }

    // MARK: Orchestrator model (docs/API.md "Orchestrator model"). The token goes to the server once and never comes back.

    func orchestratorModel() async throws -> OrchestratorModelStatus { try await send(OrchestratorModelStatus.self, "GET", "orchestrator/model") }

    /// `PUT /orchestrator/model`: a PATCH; the server restarts every running Workspace agent on save.
    func setOrchestratorModel(_ update: OrchestratorModelUpdate) async throws -> OrchestratorModelStatus {
        try await send(OrchestratorModelStatus.self, "PUT", "orchestrator/model", body: update, timeout: APIClient.slowTimeout)
    }

    /// `GET /orchestrator/models`: the models the harness in effect reports; empty when it can't say.
    func orchestratorModels() async throws -> OrchestratorModelList { try await send(OrchestratorModelList.self, "GET", "orchestrator/models") }

    func orchestratorHarness() async throws -> OrchestratorHarnessStatus { try await send(OrchestratorHarnessStatus.self, "GET", "orchestrator/harness") }

    /// `PUT /orchestrator/harness`: a PATCH; the server restarts every running Workspace agent on save, and the
    /// switch starts a fresh session (conversations don't port across harnesses).
    func setOrchestratorHarness(_ update: OrchestratorHarnessUpdate) async throws -> OrchestratorHarnessStatus {
        try await send(OrchestratorHarnessStatus.self, "PUT", "orchestrator/harness", body: update, timeout: APIClient.slowTimeout)
    }

    /// `GET /supervisor/harness`: the Supervisor's own harness and model. A server from before it has no route (404).
    func supervisorHarness() async throws -> SupervisorHarnessStatus { try await send(SupervisorHarnessStatus.self, "GET", "supervisor/harness") }

    /// `PUT /supervisor/harness`: a PATCH; it lands at the Supervisor's next turn boundary.
    func setSupervisorHarness(_ update: SupervisorHarnessUpdate) async throws -> SupervisorHarnessStatus {
        try await send(SupervisorHarnessStatus.self, "PUT", "supervisor/harness", body: update, timeout: APIClient.slowTimeout)
    }

    // MARK: Composio (outside apps, docs/API.md "Composio"). The key goes to the server once and never comes back.

    func composioStatus() async throws -> ComposioStatus { try await send(ComposioStatus.self, "GET", "composio") }

    /// `PUT /composio/key`: the server checks it with Composio before saving; a bad key is a 401 `APIError.http`.
    func setComposioKey(_ key: String) async throws -> ComposioStatus {
        try await send(ComposioStatus.self, "PUT", "composio/key", body: ComposioKeyRequest(apiKey: key), timeout: APIClient.slowTimeout)
    }

    func clearComposioKey() async throws -> ComposioStatus { try await send(ComposioStatus.self, "DELETE", "composio/key") }

    /// `POST /composio/connect`: Composio's hosted OAuth page for one app, to open in the browser.
    func composioConnect(_ toolkit: String) async throws -> ComposioConnectResponse {
        try await send(ComposioConnectResponse.self, "POST", "composio/connect", body: ComposioConnectRequest(toolkit: toolkit), timeout: APIClient.slowTimeout)
    }

    /// `GET /composio/toolkits`: one page of Composio's catalog (search by name or what it does), with your connection on each.
    func composioToolkits(search: String, cursor: String? = nil) async throws -> ComposioToolkitPage {
        var q = [URLQueryItem(name: "limit", value: "30")]
        if !search.isEmpty { q.append(URLQueryItem(name: "search", value: search)) }
        if let cursor { q.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await send(ComposioToolkitPage.self, "GET", "composio/toolkits", query: q, timeout: APIClient.slowTimeout)
    }

    /// `DELETE /composio/apps/:toolkit`: disconnects that app (every connection to it).
    func disconnectComposioApp(_ toolkit: String) async throws -> ComposioStatus {
        try await send(ComposioStatus.self, "DELETE", "composio/apps/\(toolkit)", timeout: APIClient.slowTimeout)
    }

    /// `PUT /composio/workspaces/:id`: whether that Workspace's Sessions get the Composio tools.
    func setComposioSessions(workspaceId: String, on: Bool) async throws -> ComposioStatus {
        try await send(ComposioStatus.self, "PUT", "composio/workspaces/\(workspaceId)", body: ComposioWorkspaceRequest(sessions: on))
    }

    // MARK: Server setup (docs/API.md "Server setup"): what the server's machine has, and the installs and sign-ins there.

    func setupStatus() async throws -> SetupStatus { try await send(SetupStatus.self, "GET", "setup", timeout: APIClient.slowTimeout) }

    /// `POST /setup/:tool/start`: install it when missing, then sign it in. Answers at once; poll `setupStatus`.
    func startSetup(_ tool: String) async throws -> SetupStatus { try await send(SetupStatus.self, "POST", "setup/\(tool)/start", timeout: APIClient.slowTimeout) }

    func cancelSetup(_ tool: String) async throws -> SetupStatus { try await send(SetupStatus.self, "DELETE", "setup/\(tool)/start", timeout: APIClient.slowTimeout) }

    /// The code a sign-in page showed, passed once to the CLI waiting for it.
    func setupCode(_ tool: String, code: String) async throws -> SetupStatus {
        try await send(SetupStatus.self, "POST", "setup/\(tool)/code", body: SetupCodeRequest(code: code), timeout: APIClient.slowTimeout)
    }

    // MARK: Updates (docs/API.md "Updates"): this server's own checkout against main.

    func updateStatus() async throws -> UpdateStatus { try await send(UpdateStatus.self, "GET", "update") }

    /// `POST /update/check`: fetches main first.
    func checkUpdates() async throws -> UpdateStatus { try await send(UpdateStatus.self, "POST", "update/check", timeout: 90) }

    /// `POST /update/server`: answers once it is under way; the server then restarts.
    func updateServer() async throws -> UpdateStatus { try await send(UpdateStatus.self, "POST", "update/server", timeout: 90) }

    // MARK: App releases (docs/API.md "App releases"): for a private repo, through this server's GitHub login.

    func latestRelease() async throws -> LatestRelease { try await send(LatestRelease.self, "GET", "releases/latest", timeout: 30) }

    func releaseDownload(id: Int) async throws -> ReleaseDownload { try await send(ReleaseDownload.self, "GET", "releases/assets/\(id)/url", timeout: 30) }

    // MARK: Instabox (Sessions in cloud boxes, docs/API.md "Instabox"). Tokens go to the server once and never come back.

    func instaboxStatus() async throws -> InstaboxStatus { try await send(InstaboxStatus.self, "GET", "instabox", timeout: APIClient.slowTimeout) }

    /// `POST /instabox/login`: starts the device-code sign-in; the answer's `login` is the page and code.
    func startInstaboxLogin() async throws -> InstaboxStatus { try await send(InstaboxStatus.self, "POST", "instabox/login", timeout: APIClient.slowTimeout) }

    func cancelInstaboxLogin() async throws -> InstaboxStatus { try await send(InstaboxStatus.self, "DELETE", "instabox/login", timeout: APIClient.slowTimeout) }

    /// `PUT /instabox/github`: the server checks the token with GitHub before saving it.
    func setInstaboxGithub(_ token: String) async throws -> InstaboxTokenResponse {
        try await send(InstaboxTokenResponse.self, "PUT", "instabox/github", body: InstaboxTokenRequest(token: token), timeout: APIClient.slowTimeout)
    }

    /// `POST /instabox/github/cli`: the same with the server's own `gh` sign-in (every org the user is in).
    func useInstaboxGhLogin() async throws -> InstaboxTokenResponse {
        try await send(InstaboxTokenResponse.self, "POST", "instabox/github/cli", timeout: APIClient.slowTimeout)
    }

    func setInstaboxClaude(_ token: String) async throws -> InstaboxTokenResponse {
        try await send(InstaboxTokenResponse.self, "PUT", "instabox/claude", body: InstaboxTokenRequest(token: token), timeout: APIClient.slowTimeout)
    }

    func setInstaboxSettings(_ req: InstaboxSettingsRequest) async throws -> InstaboxStatus {
        try await send(InstaboxStatus.self, "PUT", "instabox/settings", body: req, timeout: APIClient.slowTimeout)
    }

    // MARK: Agent tools (MCP servers and skills for orchestrators, docs/API.md "Agent tools"). Names only, never values.

    /// `GET /capabilities[?refresh=1]`: what every harness is configured with on the server's machine.
    func capabilityInventory(refresh: Bool = false) async throws -> CapabilityInventory {
        try await send(CapabilityInventory.self, "GET", "capabilities", query: refresh ? [URLQueryItem(name: "refresh", value: "1")] : [],
                       timeout: APIClient.slowTimeout)
    }

    /// `GET /workspaces/:id/capabilities`: one Workspace's policy with the inventory it applies to.
    func workspaceCapabilities(workspaceId: String) async throws -> WorkspaceCapabilities {
        try await send(WorkspaceCapabilities.self, "GET", "workspaces/\(workspaceId)/capabilities", timeout: APIClient.slowTimeout)
    }

    /// `PUT /workspaces/:id/capabilities`: the whole policy (deny and opt-in lists), once per change.
    func setWorkspaceCapabilityPolicy(workspaceId: String, policy: WorkspaceCapabilityPolicy) async throws -> WorkspaceCapabilities {
        try await send(WorkspaceCapabilities.self, "PUT", "workspaces/\(workspaceId)/capabilities", body: policy, timeout: APIClient.slowTimeout)
    }

    /// `GET /agents/:paneId/capabilities`: what one agent has (`paneId` may be `workspace-agent:<workspaceId>`).
    func agentCapabilities(paneId: String) async throws -> AgentCapabilities {
        try await send(AgentCapabilities.self, "GET", "agents/\(paneId)/capabilities")
    }

    /// `GET /capabilities/skills-link`: the plan, what linking Claude skills into `~/.agents/skills` would add and skip.
    func skillsLinkPlan() async throws -> SkillLinkStatus { try await send(SkillLinkStatus.self, "GET", "capabilities/skills-link") }

    /// `POST /capabilities/skills-link`: makes the planned links (never overwrites).
    func linkSkills() async throws -> SkillLinkStatus { try await send(SkillLinkStatus.self, "POST", "capabilities/skills-link") }

    /// `DELETE /capabilities/skills-link`: removes only the links Shephrd made.
    func unlinkSkills() async throws -> SkillLinkStatus { try await send(SkillLinkStatus.self, "DELETE", "capabilities/skills-link") }

    /// `GET /workspaces/known`: repos that had a Workspace and could be reopened.
    func knownWorkspaces() async throws -> KnownWorkspaces { try await send(KnownWorkspaces.self, "GET", "workspaces/known") }

    /// `POST /workspaces`: opens a Workspace on an existing git repo under home. Errors carry the server's `{error}`.
    func openWorkspace(root: String, allowDuplicateRepo: Bool? = nil) async throws -> OpenWorkspaceResult {
        try await send(OpenWorkspaceResult.self, "POST", "workspaces", body: OpenWorkspaceRequest(root: root, allowDuplicateRepo: allowDuplicateRepo), timeout: APIClient.slowTimeout)
    }

    func cloneWorkspace(repoUrl: String, parentDir: String, allowDuplicateRepo: Bool? = nil) async throws -> OpenWorkspaceResult {
        try await send(OpenWorkspaceResult.self, "POST", "workspaces",
                       body: OpenWorkspaceRequest(repoUrl: repoUrl, parentDir: parentDir, allowDuplicateRepo: allowDuplicateRepo), timeout: 360)
    }

    // MARK: Add a Workspace from GitHub (docs/API.md "GitHub"). Errors carry the server's plain-English `{error}`.

    /// `GET /github/owners`: the user and their orgs through the server's `gh` login, or why there are none.
    func githubOwners() async throws -> GithubOwners { try await send(GithubOwners.self, "GET", "github/owners", timeout: APIClient.slowTimeout) }

    /// `GET /github/owners/:owner/repos`: one page of the owner's repos, most recently pushed first, filtered by `query`.
    func githubRepos(owner: String, query: String, page: Int = 1, perPage: Int = 30) async throws -> GithubRepoPage {
        var q = [URLQueryItem(name: "page", value: String(page)), URLQueryItem(name: "perPage", value: String(perPage))]
        if !query.isEmpty { q.append(URLQueryItem(name: "q", value: query)) }
        let owner = owner.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? owner
        return try await send(GithubRepoPage.self, "GET", "github/owners/\(owner)/repos", query: q, timeout: APIClient.slowTimeout)
    }

    /// `POST /github/clone`: starts cloning `fullName` into the code folder and opening it (poll `githubCloneJob`).
    func githubClone(fullName: String) async throws -> GithubCloneJob {
        try await send(GithubCloneJob.self, "POST", "github/clone", body: GithubCloneRequest(fullName: fullName))
    }

    func githubCloneJob(id: String) async throws -> GithubCloneJob { try await send(GithubCloneJob.self, "GET", "github/clone/\(id)") }

    // MARK: Calls (a voice call with a Workspace's agent, docs/API.md "Calls"). Errors are `APIError.http` whose body is
    // a `CallError` (`no-key` 503, `provider-error` 502, `not-found` 404); `CallController.startErrorMessage` reads it.

    /// `POST /calls`: mints a call for the Workspace. The answer carries the short-lived client secret; never log it.
    func startCall(workspaceId: String) async throws -> CallSession {
        try await send(CallSession.self, "POST", "calls", body: CallStartRequest(workspaceId: workspaceId), timeout: APIClient.slowTimeout)
    }

    /// `GET /calls/:id`: the call without its client secret.
    func getCall(_ callId: String) async throws -> CallSession { try await send(CallSession.self, "GET", "calls/\(callId)") }

    /// `POST /calls/:id/tool`: runs one realtime function call on the server. Always 200 with an `output` for the model.
    func callTool(callId: String, _ req: CallToolRequest) async throws -> CallToolResult {
        try await send(CallToolResult.self, "POST", "calls/\(callId)/tool", body: req, timeout: APIClient.slowTimeout)
    }

    /// `POST /calls/:id/end`: the transcript; the server posts the call's summary into the Workspace agent chat.
    func endCall(callId: String, _ req: CallEndRequest) async throws -> CallEndResult {
        try await send(CallEndResult.self, "POST", "calls/\(callId)/end", body: req, timeout: APIClient.slowTimeout)
    }

    private struct PlaybookUndo: Encodable {
        var changeId: String
        var workspaceId: String?
    }

    private struct PromptAnswer: Encodable {
        var optionIndex: Int?
        var text: String?
        var expect: String?
    }

    private struct StartAlignment: Encodable {
        var orchestratorId: String
        var topic: String
        var meetingId: String?
    }
}

/// Type-erases an `Encodable` so `request` can take any body.
private struct AnyEncodable: Encodable {
    let value: Encodable
    init(_ value: Encodable) { self.value = value }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}
