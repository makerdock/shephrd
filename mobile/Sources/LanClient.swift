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

    private func request(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Encodable? = nil, timeout: TimeInterval? = nil) -> URLRequest {
        var url = base.appendingPathComponent(path)
        if !query.isEmpty, var c = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            c.queryItems = query
            url = c.url ?? url
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if let timeout { req.timeoutInterval = timeout }
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONEncoder().encode(Box(body))
        }
        return req
    }

    private func send<T: Decodable>(_ type: T.Type, _ method: String, _ path: String, query: [URLQueryItem] = [], body: Encodable? = nil, timeout: TimeInterval? = nil) async throws -> T {
        let (data, response) = try await session.data(for: request(method, path, query: query, body: body, timeout: timeout))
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

    /// `GET /api/server`: which server this is (on the phone's allowlist), for a pairing made before servers had an id.
    func server() async throws -> ServerInfo { try await send(ServerInfo.self, "GET", "api/server") }

    /// `GET /api/machines`: this server, its paired devices, cloud boxes and NoMac (read-only, on the phone's allowlist).
    func machines() async throws -> MachineList { try await send(MachineList.self, "GET", "api/machines") }

    /// `GET /api/settings`: the primary harness per level (`HarnessSettings`), edited in "All projects". Allowlisted.
    func harnessSettings() async throws -> HarnessSettings { try await send(HarnessSettings.self, "GET", "api/settings") }

    /// `PUT /api/settings`: set the primary harness (the server takes either field alone); answers the whole stored object.
    func setHarnessSettings(_ body: HarnessSettings) async throws -> HarnessSettings {
        try await send(HarnessSettings.self, "PUT", "api/settings", body: body)
    }

    /// `GET /api/settings/phone`: the Settings page (harness, model, Instabox), secret-free. Allowlisted.
    func phoneSettings() async throws -> PhoneSettings { try await send(PhoneSettings.self, "GET", "api/settings/phone") }

    /// `GET /api/keys/phone`: Keys & secrets, read-only metadata (never a value or hint). Allowlisted.
    func keys() async throws -> KeysStatus { try await send(KeysStatus.self, "GET", "api/keys/phone", timeout: 30) }

    /// `PUT /api/settings/phone`: only the fields set; the server validates every value and answers the new settings.
    /// Turning Instabox on reads its CLI, so it gets the longer timeout.
    func setPhoneSettings(_ update: PhoneSettingsUpdate) async throws -> PhoneSettings {
        try await send(PhoneSettings.self, "PUT", "api/settings/phone", body: update, timeout: 60)
    }

    /// Cancels every request in flight, the event stream included, and retires the sessions: switching servers or
    /// unpairing leaves nothing of the old connection running. The client can't be used afterwards.
    func invalidate() {
        session.invalidateAndCancel()
        streamSession.invalidateAndCancel()
    }

    /// `DELETE /api/lan/me`: this device revokes its own token on the server (allowlisted; no id, so only itself). Before
    /// "Unpair" forgets the server: 401 means it was already dead, anything else but 2xx leaves it valid.
    func revokeSelf() async -> RevokeOutcome {
        await ServerRevoke.send(to: base.appendingPathComponent("api/lan/me"), token: token, host: base.host ?? "the server", session: session)
    }

    /// `POST /api/lan/push`: this phone's APNs token and mute switch (only what is set changes).
    func push(_ body: LanPushRequest) async throws -> LanPush { try await send(LanPush.self, "POST", "api/lan/push", body: body) }

    func state() async throws -> FleetState { try await send(FleetState.self, "GET", "api/state") }

    func workspaceAgent(_ workspaceId: String) async throws -> WorkspaceAgentContent {
        try await send(WorkspaceAgentContent.self, "GET", "api/workspaces/\(workspaceId)/agent")
    }

    /// The agent and one page of its chat: the newest `limit` messages before `before` (the newest without it).
    func workspaceAgent(_ workspaceId: String, limit: Int, before: String?) async throws -> WorkspaceAgentContent {
        let query = [URLQueryItem(name: "limit", value: String(limit))] + (before.map { [URLQueryItem(name: "before", value: $0)] } ?? [])
        return try await send(WorkspaceAgentContent.self, "GET", "api/workspaces/\(workspaceId)/agent", query: query)
    }

    /// `attachments`: `UploadedImage.path`s from `upload` (at most 5); the Mac puts them after the text for the agent.
    /// `clientId`: the message's own id, the same on Retry; true when the Mac already had it (`duplicate`, not sent twice).
    @discardableResult
    func sendToWorkspaceAgent(_ workspaceId: String, text: String, attachments: [String] = [], clientId: String? = nil) async throws -> Bool {
        let body = WorkspaceAgentMessageRequest(text: text, attachments: attachments.isEmpty ? nil : attachments, clientId: clientId)
        return try await send(MessageSendResult.self, "POST", "api/workspaces/\(workspaceId)/agent/messages", body: body).duplicate == true
    }

    /// `POST /api/workspaces/:id/agent/interrupt`: Stop, the current turn ends. 404 on a server from before the phone had it.
    /// 45 s: on Codex and Devin the server waits up to 30 s for `acpx … cancel` before it answers.
    func interruptWorkspaceAgent(_ workspaceId: String) async throws {
        _ = try await send(Ok.self, "POST", "api/workspaces/\(workspaceId)/agent/interrupt", timeout: 45)
    }

    /// `POST /api/workspaces/:id/uploads`: one image (raw bytes, `image/jpeg` or `image/png`), with upload progress 0…1.
    /// The Mac cleans and stores it and answers with its path for the next message.
    func upload(_ workspaceId: String, data: Data, contentType: String, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedImage {
        try await uploadImage(to: "api/workspaces/\(workspaceId)/uploads", data: data, contentType: contentType, progress: progress)
    }

    /// One image's raw bytes to an upload route (a Workspace's or the ideas'), with progress.
    private func uploadImage(to path: String, data: Data, contentType: String, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedImage {
        var req = request("POST", path)
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        // A few MB over Wi-Fi can take longer than the 15 s the other requests get.
        req.timeoutInterval = 120
        let (body, response) = try await session.upload(for: req, from: data, delegate: UploadProgress(progress))
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 401 && token != nil { throw Failure.unauthorized }
            let message = (try? JSONDecoder().decode([String: String].self, from: body))?["error"] ?? ""
            throw Failure.http(http.statusCode, message)
        }
        return try JSONDecoder().decode(UploadedImage.self, from: body)
    }

    // MARK: Ideas (#77; docs/API.md "Ideas", every route on the LAN allowlist)

    /// `GET /api/ideas`: every idea, sorted by id (`[]` while the ideas folder doesn't exist). Live via SSE `ideas`.
    func ideas() async throws -> [Idea] { try await send([Idea].self, "GET", "api/ideas") }

    /// `POST /api/ideas`: makes the idea (a folder in the Mac's ideas folder) and starts its planning agent.
    func newIdea(_ body: NewIdeaRequest) async throws -> NewIdeaResult {
        // Making the folder and starting the agent's herdr tab can take longer than the session's 15 s.
        try await send(NewIdeaResult.self, "POST", "api/ideas", body: body, timeout: 45)
    }

    /// `POST /api/ideas/uploads`: one image for a new idea or an idea chat, as `upload` (raw bytes, with progress).
    func uploadIdeaImage(data: Data, contentType: String, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedImage {
        try await uploadImage(to: "api/ideas/uploads", data: data, contentType: contentType, progress: progress)
    }

    /// `POST /api/ideas/:id/agent`: starts its planning agent (`restart` closes the running one first).
    func startIdeaAgent(_ id: String, restart: Bool) async throws -> StartIdeaAgentResult {
        try await send(StartIdeaAgentResult.self, "POST", "api/ideas/\(id)/agent", body: StartIdeaAgentRequest(restart: restart ? true : nil), timeout: 45)
    }

    /// `GET /api/ideas/:id/graduate`: where graduating would move the idea, and whether it can now.
    func graduatePreview(_ id: String) async throws -> GraduateIdeaPreview {
        try await send(GraduateIdeaPreview.self, "GET", "api/ideas/\(id)/graduate")
    }

    /// `POST /api/ideas/:id/graduate`: a 4/4 idea becomes a Workspace (its folder moves to its own repo folder).
    func graduateIdea(_ id: String) async throws -> GraduateIdeaResult {
        try await send(GraduateIdeaResult.self, "POST", "api/ideas/\(id)/graduate", timeout: 60)
    }

    /// `POST /api/ideas/:id/archive`: hide the idea (never deleted; its idle agents stop) or bring it back.
    func setIdeaArchived(_ id: String, archived: Bool) async throws -> Idea {
        try await send(Idea.self, "POST", "api/ideas/\(id)/archive", body: ArchiveIdeaRequest(archived: archived), timeout: 45)
    }

    /// `POST /api/ideas/:id/rename`: the idea's display name (IDEA.md's title, its agents' tab labels); never its folder.
    func renameIdea(_ id: String, name: String) async throws -> RenameIdeaResult {
        try await send(RenameIdeaResult.self, "POST", "api/ideas/\(id)/rename", body: RenameIdeaRequest(name: name))
    }

    /// `POST /api/ideas/:id/suggest-name`: a name from the idea's description (one AI turn, ≤ 5 s; else its first words).
    func suggestIdeaName(_ id: String) async throws -> IdeaNameSuggestion {
        try await send(IdeaNameSuggestion.self, "POST", "api/ideas/\(id)/suggest-name", timeout: 30)
    }

    /// `POST /api/ideas/notes` (#96): a note idea (a title and a line; no folder, no agent).
    func jotIdea(_ body: IdeaNoteRequest) async throws -> Idea {
        try await send(Idea.self, "POST", "api/ideas/notes", body: body)
    }

    /// `PATCH /api/ideas/:id`: a note idea's title or note (409 for an idea with a folder).
    func updateIdeaNote(_ id: String, _ body: IdeaNoteRequest) async throws -> Idea {
        try await send(Idea.self, "PATCH", "api/ideas/\(id)", body: body)
    }

    /// `DELETE /api/ideas/:id`: deletes a note idea; never a folder (409).
    func deleteIdeaNote(_ id: String) async throws {
        _ = try await send(Ok.self, "DELETE", "api/ideas/\(id)")
    }

    /// `POST /api/ideas/:id/start`: the note becomes a real idea (its folder, its planning agent) with the PRD under way.
    func startIdeaNote(_ id: String) async throws -> NewIdeaResult {
        try await send(NewIdeaResult.self, "POST", "api/ideas/\(id)/start", timeout: 45)
    }

    /// `GET /api/ideas/:id/chat`: its planning agent's chat, one page; 404 when no agent is running.
    func ideaChat(_ id: String, limit: Int, before: String?) async throws -> SessionChat {
        try await send(SessionChat.self, "GET", "api/ideas/\(id)/chat", query: Self.pageQuery(limit, before))
    }

    /// `POST /api/ideas/:id/messages`: a message to its planning agent; `attachments` from `uploadIdeaImage`.
    /// `clientId`: the message's own id, the same on Retry; true when the Mac already had it (`duplicate`, not sent twice).
    @discardableResult
    func sendToIdea(_ id: String, text: String, attachments: [String] = [], clientId: String? = nil) async throws -> Bool {
        let body = WorkspaceAgentMessageRequest(text: text, attachments: attachments.isEmpty ? nil : attachments, clientId: clientId)
        return try await send(MessageSendResult.self, "POST", "api/ideas/\(id)/messages", body: body).duplicate == true
    }

    /// `GET /api/supervisor`: the Supervisor's agent, state and settings, and one page of its chat.
    func supervisor(limit: Int, before: String?) async throws -> SupervisorResponse {
        try await send(SupervisorResponse.self, "GET", "api/supervisor", query: Self.pageQuery(limit, before))
    }

    /// `POST /api/supervisor/messages`: a message to the Supervisor; `attachments` from `uploadSupervisorImage`.
    /// `clientId`: the message's own id, the same on Retry; true when the Mac already had it (`duplicate`, not sent twice).
    @discardableResult
    func sendToSupervisor(text: String, attachments: [String] = [], clientId: String? = nil) async throws -> Bool {
        let body = WorkspaceAgentMessageRequest(text: text, attachments: attachments.isEmpty ? nil : attachments, clientId: clientId)
        return try await send(MessageSendResult.self, "POST", "api/supervisor/messages", body: body).duplicate == true
    }

    /// `POST /api/supervisor/uploads`: one image for the Supervisor chat, as `upload` (raw bytes, with progress).
    func uploadSupervisorImage(data: Data, contentType: String, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedImage {
        try await uploadImage(to: "api/supervisor/uploads", data: data, contentType: contentType, progress: progress)
    }

    /// `GET /api/sessions/:id/chat`: a live Session's Lead chat, one page (`SessionChat`: its pane id, content, page).
    func sessionChat(_ tabId: String, limit: Int, before: String?) async throws -> SessionChat {
        try await send(SessionChat.self, "GET", "api/sessions/\(tabId)/chat", query: Self.pageQuery(limit, before))
    }

    /// `POST /api/sessions/:id/messages`: a message to the Session's Lead agent.
    /// `clientId`: the message's own id, the same on Retry; true when the Mac already had it (`duplicate`, not sent twice).
    @discardableResult
    func sendToSession(_ tabId: String, text: String, attachments: [String] = [], clientId: String? = nil) async throws -> Bool {
        let body = WorkspaceAgentMessageRequest(text: text, attachments: attachments.isEmpty ? nil : attachments, clientId: clientId)
        return try await send(MessageSendResult.self, "POST", "api/sessions/\(tabId)/messages", body: body).duplicate == true
    }

    /// `GET /api/closed-sessions/:id/content`: a closed Session's transcript, read-only, one page.
    func closedContent(_ closedId: String, limit: Int, before: String?) async throws -> PagedChannel {
        try await send(PagedChannel.self, "GET", "api/closed-sessions/\(closedId)/content", query: Self.pageQuery(limit, before))
    }

    private static func pageQuery(_ limit: Int, _ before: String?) -> [URLQueryItem] {
        [URLQueryItem(name: "limit", value: String(limit))] + (before.map { [URLQueryItem(name: "before", value: $0)] } ?? [])
    }

    func plan(_ orchestratorId: String) async throws -> ProjectPlan {
        try await send(ProjectPlan.self, "GET", "api/orchestrators/\(orchestratorId)/plan")
    }

    /// `GET /api/workspaces/:id/attention`: that Workspace's "Needs you" feed (the Mac's card). Live via the SSE `attention` event.
    func attention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send([AttentionItem].self, "GET", "api/workspaces/\(workspaceId)/attention")
    }

    /// `GET /api/system/load`: the Mac's load guard reading (read-only on the LAN allowlist).
    func systemLoad() async throws -> SystemLoad {
        try await send(SystemLoad.self, "GET", "api/system/load")
    }

    /// `POST /api/system/slots/cancel` or `/move-to-cloud` (on the phone's allowlist): a queued local launch.
    func slotAction(_ action: String, id: String) async throws -> SlotActionResult {
        try await send(SlotActionResult.self, "POST", "api/system/slots/\(action)", body: ["id": id])
    }

    /// `GET /api/attention/ideas`: the idea checklist's open cards (#90), newest first.
    func ideaAttention() async throws -> [AttentionItem] {
        try await send([AttentionItem].self, "GET", "api/attention/ideas")
    }

    /// `POST /api/ideas/:id/answer`: a choice on an idea card (a logo pick, Approve, a redirect with its note…).
    func answerIdea(_ id: String, _ answer: IdeaAnswerRequest) async throws {
        _ = try await send(Ok.self, "POST", "api/ideas/\(id)/answer", body: answer, timeout: 45)
    }

    /// `GET /api/workspaces/:id/attention/cleared`: the cards that cleared themselves ("Cleared (n)"). Live via SSE
    /// `attention` `cleared`.
    func clearedAttention(_ workspaceId: String) async throws -> [AttentionCleared] {
        try await send([AttentionCleared].self, "GET", "api/workspaces/\(workspaceId)/attention/cleared")
    }

    /// `GET /api/workspaces/:id/attention/recovering`: the cards an agent is fixing. Live via SSE `attention` `recovering`.
    func recoveringAttention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send([AttentionItem].self, "GET", "api/workspaces/\(workspaceId)/attention/recovering")
    }

    /// `GET /api/workspaces/:id/scheduler/:kind/:itemId/runs`: a reminder's or routine's run log, newest first (on the phone's allowlist).
    func schedulerRuns(workspaceId: String, kind: SchedulerKind, itemId: String, before: Int? = nil, limit: Int = 20) async throws -> SchedulerRunPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        return try await send(SchedulerRunPage.self, "GET", "api/workspaces/\(workspaceId)/scheduler/\(kind.rawValue)/\(itemId)/runs", query: query)
    }

    /// `GET /api/workspaces/:id/attention/snoozed`: that Workspace's snoozed cards ("Snoozed (n)"). Live via SSE `attention` `snoozed`.
    func snoozedAttention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send([AttentionItem].self, "GET", "api/workspaces/\(workspaceId)/attention/snoozed")
    }

    /// `POST /api/attention/snooze` (on the LAN allowlist): hide a card until `until` (epoch ms) or until it changes.
    func snoozeAttention(id: String, until: Double) async throws -> AttentionSnoozeResult {
        struct Body: Encodable { var id: String; var until: Double }
        return try await send(AttentionSnoozeResult.self, "POST", "api/attention/snooze", body: Body(id: id, until: until))
    }

    /// `POST /api/attention/unsnooze` (on the LAN allowlist): bring a snoozed card back now.
    func unsnoozeAttention(id: String) async throws {
        _ = try await send(Ok.self, "POST", "api/attention/unsnooze", body: ["id": id])
    }

    /// `POST /api/attention/outcome`: decide on a delivered plan/ops/answer card.
    func decideOutcome(id: String, decision: OutcomeDecisionKind, note: String?) async throws {
        var body = ["id": id, "decision": decision.rawValue]
        if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["note"] = note }
        _ = try await send(Ok.self, "POST", "api/attention/outcome", body: body)
    }

    /// `POST /api/prompts/:id/answer`: answers a Session's hook-held AskUserQuestion or permission prompt (no keys are
    /// sent). Returns once its hook took the answer; `Failure.http(409, …)` when it is no longer waiting.
    func answerPrompt(id: String, answer: PendingPromptAnswer) async throws {
        _ = try await send(Ok.self, "POST", "api/prompts/\(id)/answer", body: answer)
    }

    /// `POST /api/screen-prompts/:id/answer` (on the LAN allowlist): answers the terminal prompt a stuck agent is waiting
    /// on, by the card's prompt id: an option index or text. The Mac types it, re-reads the screen and says whether the
    /// agent moved on. `Failure.http(409, …)` when the prompt left the screen or changed.
    func answerScreenPrompt(id: String, answer: ScreenPromptAnswer) async throws -> ScreenPromptAnswerResult {
        try await send(ScreenPromptAnswerResult.self, "POST", "api/screen-prompts/\(id)/answer", body: answer, timeout: 30)
    }

    /// `POST /api/secrets/:id/answer` (on the LAN allowlist): saves the value an agent asked for (`request_secret`) into the
    /// env file the request names, or cancels it. The value is only in this body; the reply never carries it.
    func answerSecret(id: String, answer: SecretAnswer) async throws {
        _ = try await send(Ok.self, "POST", "api/secrets/\(id)/answer", body: answer)
    }

    /// `POST /api/secrets/:id/file?filename=` (on the LAN allowlist): the file a `file` secret card asked for, as raw bytes
    /// (at most the card's `maxBytes`). The server stores it at mode 600; the reply carries no content.
    func answerSecretFile(id: String, filename: String, data: Data) async throws {
        var req = request("POST", "api/secrets/\(id)/file", query: [URLQueryItem(name: "filename", value: filename)], timeout: 60)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (body, response) = try await session.upload(for: req, from: data)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 401 && token != nil { throw Failure.unauthorized }
            let message = (try? JSONDecoder().decode([String: String].self, from: body))?["error"] ?? String(decoding: body, as: UTF8.self)
            throw Failure.http(http.statusCode, message)
        }
    }

    /// `POST /api/attention/merge` (on the LAN allowlist): squash-merge a card's PR after the confirm tap. `url` pins the
    /// PR the confirm showed; the Mac refuses any other, and any PR that is a draft, conflicting or failing checks.
    /// `gh pr merge` can take a while, so this waits longer than the session's 15 s.
    /// A refusal or `gh` failure throws `MergeRefused` (`AttentionMergeError`: one plain line, `gh`'s words for Details,
    /// the card read again).
    func mergeAttention(id: String, url: String, anyway: Bool = false) async throws {
        struct Body: Encodable { var id: String; var url: String; var anyway: Bool? }
        let body = Body(id: id, url: url, anyway: anyway ? true : nil)
        let (data, response) = try await session.data(for: request("POST", "api/attention/merge", body: body, timeout: 75))
        guard let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) else { return }
        if http.statusCode == 401 && token != nil { throw Failure.unauthorized }
        if let e = try? JSONDecoder().decode(AttentionMergeError.self, from: data) { throw MergeRefused(error: e) }
        throw Failure.http(http.statusCode, String(decoding: data, as: UTF8.self))
    }

    /// `POST /api/attention/merge` answered with a refusal the card can show (`AttentionMergeError`).
    struct MergeRefused: Error { let error: AttentionMergeError }

    /// `GET /api/attention/pr-status?id=` (on the LAN allowlist): the card again with its PR read fresh (≤ 15 s old).
    func attentionPrStatus(id: String) async throws -> AttentionItem {
        try await send(AttentionPrStatus.self, "GET", "api/attention/pr-status", query: [URLQueryItem(name: "id", value: id)], timeout: 30).item
    }

    /// `POST /api/attention/fix` (on the LAN allowlist): "Fix conflicts" / "Fix checks"; a closed Session is reopened.
    func fixAttention(id: String, problem: AttentionFixProblem) async throws -> AttentionFixResult {
        try await send(AttentionFixResult.self, "POST", "api/attention/fix", body: ["id": id, "problem": problem.rawValue], timeout: 60)
    }

    /// `POST /api/attention/pr-dismiss` (on the LAN allowlist): dismiss a "✓ Merged" / "Closed" card or an agent's
    /// feedback report, and no other.
    func dismissSettledAttention(id: String) async throws {
        _ = try await send(Ok.self, "POST", "api/attention/pr-dismiss", body: ["id": id])
    }

    /// `GET /api/standups`: one standup per project (Workspace folder) across every Workspace (the Overview page). The Mac waits at
    /// most ~8 s for regenerations (inside this session's 15 s timeout); the rest arrive as SSE `standups` events.
    func standups() async throws -> [Standup] { try await send([Standup].self, "GET", "api/standups") }
    /// `GET /api/standups?workspaceId=`: one project's standup (empty when it has nothing to report).
    func standups(workspaceId: String) async throws -> [Standup] {
        try await send([Standup].self, "GET", "api/standups", query: [URLQueryItem(name: "workspaceId", value: workspaceId)])
    }

    /// `GET /api/slack-summary` (on the LAN allowlist, read-only): the Overview's Slack card, cached on the server.
    func slackSummary() async throws -> SlackSummary { try await send(SlackSummary.self, "GET", "api/slack-summary") }

    /// `POST /api/slack-summary/refresh`: reads Slack again (at most once a minute; reads only), waiting up to ~25 s.
    func refreshSlackSummary() async throws -> SlackSummary {
        try await send(SlackSummary.self, "POST", "api/slack-summary/refresh", timeout: 40)
    }

    /// `POST /api/slack-summary/items/:id/work` (allowlisted): the item goes to that Workspace's agent as a new request.
    func workOnSlackItem(_ id: String, workspaceId: String) async throws -> SlackItemResult {
        try await send(SlackItemResult.self, "POST", "api/slack-summary/items/\(id)/work", body: SlackWorkRequest(workspaceId: workspaceId))
    }

    /// `POST /api/slack-summary/items/:id/dismiss` (allowlisted): hidden for good.
    func dismissSlackItem(_ id: String) async throws -> SlackItemResult {
        try await send(SlackItemResult.self, "POST", "api/slack-summary/items/\(id)/dismiss")
    }

    // MARK: Calls (docs/API.md "Calls"; on the LAN allowlist)

    /// `POST /api/calls`: a voice call with a Workspace's agent. The Mac mints a short-lived client secret for this call
    /// (never its OpenAI key). A refusal (`no-key` 503, `provider-error` 502, `not-found` 404, `budget` 429) throws
    /// `CallRefused`. `topic`: what the call is about (a Needs-you card's title); the call opens there.
    func startCall(workspaceId: String, topic: String? = nil) async throws -> CallSession {
        let (data, response) = try await session.data(for: request("POST", "api/calls", body: CallStartRequest(workspaceId: workspaceId, topic: topic), timeout: 30))
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 401 && token != nil { throw Failure.unauthorized }
            if let e = try? JSONDecoder().decode(CallError.self, from: data) { throw CallRefused(status: http.statusCode, error: e) }
            throw Failure.http(http.statusCode, String(decoding: data, as: UTF8.self))
        }
        return try JSONDecoder().decode(CallSession.self, from: data)
    }

    /// A refused `POST /api/calls` (`CallError`); the call screen turns it into one plain line.
    struct CallRefused: Error { let status: Int; let error: CallError }

    /// `POST /api/calls/:id/tool`: runs one tool the model called, on the Mac. Always 200 with an `output` for the model.
    func callTool(_ callId: String, _ body: CallToolRequest) async throws -> CallToolResult {
        try await send(CallToolResult.self, "POST", "api/calls/\(callId)/tool", body: body, timeout: 60)
    }

    /// `POST /api/calls/:id/resume`: the socket dropped; a fresh client secret for the same call, seeded with the
    /// transcript so far. Throws on a refusal (`expired` 410 once the call ended or hit its cap, `no-key`, `provider-error`).
    func resumeCall(_ callId: String, _ body: CallResumeRequest) async throws -> CallSession {
        try await send(CallSession.self, "POST", "api/calls/\(callId)/resume", body: body, timeout: 30)
    }

    /// `POST /api/calls/:id/end`: the transcript; the Mac posts the call's summary into the Workspace agent chat.
    func endCall(_ callId: String, _ body: CallEndRequest) async throws -> CallEndResult {
        try await send(CallEndResult.self, "POST", "api/calls/\(callId)/end", body: body, timeout: 60)
    }

    /// `GET /api/workspaces/known`: repos that had a Workspace and aren't open now.
    /// `GET /api/composio`: which outside apps are connected through Composio. No key; disconnecting, the key and the
    /// per-Workspace switches stay on the Mac (Settings → Apps).
    func composio() async throws -> ComposioStatus { try await send(ComposioStatus.self, "GET", "api/composio") }

    /// `GET /api/composio/toolkits`: Composio's catalog (1,800+ apps), searched, with your connection on each.
    func composioToolkits(search: String) async throws -> ComposioToolkitPage {
        var q = [URLQueryItem(name: "limit", value: "30")]
        if !search.isEmpty { q.append(URLQueryItem(name: "search", value: search)) }
        return try await send(ComposioToolkitPage.self, "GET", "api/composio/toolkits", query: q)
    }

    /// `POST /api/composio/connect`: Composio's hosted sign-in page for one app, opened in Safari.
    func composioConnect(_ toolkit: String) async throws -> ComposioConnectResponse {
        try await send(ComposioConnectResponse.self, "POST", "api/composio/connect", body: ComposioConnectRequest(toolkit: toolkit))
    }

    // MARK: Agent tools (docs/API.md "Agent tools"; AgentTools.swift)

    /// `GET /api/agents/:paneId/capabilities`: one agent's MCP servers and skills (`paneId` is a Session's lead pane or
    /// `workspace-agent:<workspaceId>`). On the phone's allowlist.
    func agentCapabilities(_ paneId: String) async throws -> AgentCapabilities {
        try await send(AgentCapabilities.self, "GET", "api/agents/\(paneId)/capabilities")
    }

    /// `GET /api/workspaces/:id/capabilities`: the Workspace's policy with the inventory it applies to. On the allowlist.
    func workspaceCapabilities(_ workspaceId: String) async throws -> WorkspaceCapabilities {
        try await send(WorkspaceCapabilities.self, "GET", "api/workspaces/\(workspaceId)/capabilities")
    }

    /// `PUT /api/workspaces/:id/capabilities`: the whole policy in one write. Needs a `full`-scope device; a `phone`
    /// token gets 404 from the listener, so the view only offers it to a full-scope device (`LanMe.scope`).
    func saveWorkspaceCapabilities(_ workspaceId: String, _ policy: WorkspaceCapabilityPolicy) async throws -> WorkspaceCapabilities {
        var req = request("PUT", "api/workspaces/\(workspaceId)/capabilities", body: policy)
        req.setValue("1", forHTTPHeaderField: "X-Shephrd")
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 401 && token != nil { throw Failure.unauthorized }
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"] ?? String(decoding: data, as: UTF8.self)
            throw Failure.http(http.statusCode, message)
        }
        return try JSONDecoder().decode(WorkspaceCapabilities.self, from: data)
    }

    // MARK: Skills (docs/API.md "Skills"; SkillsView.swift). Both reads are on the phone's allowlist; there is no write here.

    /// `GET /api/skills`: the registry overview (what is installed, its state and source).
    func skillsOverview() async throws -> SkillsOverview { try await send(SkillsOverview.self, "GET", "api/skills") }

    /// `GET /api/workspaces/:id/skills`: the Workspace's project skills and the user skills it sees.
    func workspaceSkills(_ workspaceId: String) async throws -> WorkspaceSkills {
        try await send(WorkspaceSkills.self, "GET", "api/workspaces/\(workspaceId)/skills")
    }

    /// `GET /api/workspaces/:id/composer-skills`: the composer's `/` list (on the phone's allowlist).
    func composerSkills(_ workspaceId: String) async throws -> ComposerSkills {
        try await send(ComposerSkills.self, "GET", "api/workspaces/\(workspaceId)/composer-skills")
    }

    func knownWorkspaces() async throws -> KnownWorkspaces { try await send(KnownWorkspaces.self, "GET", "api/workspaces/known") }

    /// `POST /api/workspaces`: opens a Workspace on an existing git repo inside the Mac user's home. The Mac checks the
    /// path; nothing is cloned or created.
    func openWorkspace(root: String) async throws -> OpenWorkspaceResult {
        try await send(OpenWorkspaceResult.self, "POST", "api/workspaces", body: OpenWorkspaceRequest(root: root))
    }

    /// `POST /api/workspaces` with `repoUrl` + `parentDir`: clones an HTTPS or SSH git URL into a new folder inside the
    /// Mac user's home, then opens it (workspaces/open.ts checks the URL and the parent as strictly as a path). A clone
    /// can take minutes, so it gets the long timeout the Mac gives it.
    func cloneWorkspace(repoUrl: String, parentDir: String) async throws -> OpenWorkspaceResult {
        try await send(OpenWorkspaceResult.self, "POST", "api/workspaces",
                       body: OpenWorkspaceRequest(repoUrl: repoUrl, parentDir: parentDir), timeout: 360)
    }

    // MARK: Add from GitHub (docs/API.md "GitHub"): the Mac's own `gh` login lists; the phone only names `owner/repo`.

    /// `GET /api/github/owners`: you and your orgs, or why there are none (no `gh`, signed out).
    func githubOwners() async throws -> GithubOwners { try await send(GithubOwners.self, "GET", "api/github/owners", timeout: 60) }

    /// `GET /api/github/owners/:owner/repos`: one page, most recently pushed first, filtered by `query`.
    func githubRepos(owner: String, query: String, page: Int) async throws -> GithubRepoPage {
        var q = [URLQueryItem(name: "page", value: String(page)), URLQueryItem(name: "perPage", value: "30")]
        if !query.isEmpty { q.append(URLQueryItem(name: "q", value: query)) }
        let owner = owner.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? owner
        return try await send(GithubRepoPage.self, "GET", "api/github/owners/\(owner)/repos", query: q, timeout: 60)
    }

    /// `POST /api/github/clone`: starts cloning `fullName` into the Mac's code folder and opening it (poll `githubCloneJob`).
    func githubClone(fullName: String) async throws -> GithubCloneJob {
        try await send(GithubCloneJob.self, "POST", "api/github/clone", body: GithubCloneRequest(fullName: fullName))
    }

    func githubCloneJob(id: String) async throws -> GithubCloneJob { try await send(GithubCloneJob.self, "GET", "api/github/clone/\(id)") }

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

    /// `GET /api/workspaces/:id/pull-requests`: the PRs the Workspace's Sessions raised, open or merged, with state and merge-readiness.
    func workspacePrs(_ workspaceId: String) async throws -> WorkspacePrs {
        try await send(WorkspacePrs.self, "GET", "api/workspaces/\(workspaceId)/pull-requests", timeout: 30)
    }

    /// `GET /api/workspaces/:id/todos`: every live Session's open todos, PR chips and the Needs-you rows.
    func workspaceTodos(_ workspaceId: String) async throws -> WorkspaceTodos {
        try await send(WorkspaceTodos.self, "GET", "api/workspaces/\(workspaceId)/todos", timeout: 30)
    }

    /// `GET /api/artifacts?workspace=`: a Workspace's HTML artifacts, newest first.
    func artifacts(_ workspaceId: String) async throws -> [Artifact] {
        var c = URLComponents(url: base.appendingPathComponent("api/artifacts"), resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "workspace", value: workspaceId)]
        var req = URLRequest(url: c.url!)
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw http.statusCode == 401 && token != nil ? Failure.unauthorized : Failure.http(http.statusCode, String(decoding: data, as: UTF8.self))
        }
        return try JSONDecoder().decode([Artifact].self, from: data)
    }

    /// `GET /api/artifact-actions/:id`: the artifact's quick actions (the first call may wait on the Mac's model run).
    func artifactActions(_ id: String) async throws -> ArtifactActions {
        try await send(ArtifactActions.self, "GET", "api/artifact-actions/\(id)")
    }

    /// `POST /api/artifact-actions/:id`: run one by index; the Mac sends its prompt to the artifact's owner.
    func runArtifactAction(_ id: String, index: Int, version: Int) async throws -> RunArtifactActionResult {
        try await send(RunArtifactActionResult.self, "POST", "api/artifact-actions/\(id)", body: RunArtifactActionRequest(index: index, version: version))
    }

    /// `GET /api/artifacts/:id/decision`: the plan this artifact is, for its page's Needs-you band.
    func artifactDecisionState(_ id: String) async throws -> ArtifactDecisionState {
        try await send(ArtifactDecisionState.self, "GET", "api/artifacts/\(id)/decision")
    }

    /// `POST /api/artifacts/:id/decision`: the page's Approve / Request changes; the Mac decides it like the chat card.
    func decideArtifact(_ id: String, _ request: ArtifactDecisionRequest) async throws -> ArtifactDecisionResult {
        try await send(ArtifactDecisionResult.self, "POST", "api/artifacts/\(id)/decision", body: request)
    }

    /// The in-app viewer's fetch (`ArtifactSchemeHandler`): one file of an artifact, `api/<path>`, over the pinned
    /// connection. The device token is added here, natively; the page's JavaScript never sees it or the Mac's address.
    func artifactFetch() -> ArtifactSchemeHandler.Fetch {
        let session = session, base = base, token = token
        return { path in
            guard let url = URL(string: base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/api/" + path) else {
                throw URLError(.badURL)
            }
            var req = URLRequest(url: url)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            return (data, http)
        }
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

    /// A `ChannelContent` with the page it is (`?limit=`), as `/closed-sessions/:id/content` sends it.
    struct PagedChannel: Decodable {
        var content: ChannelContent
        var page: TranscriptPage?
        init(from decoder: Decoder) throws {
            content = try ChannelContent(from: decoder)
            page = try? decoder.container(keyedBy: Keys.self).decodeIfPresent(TranscriptPage.self, forKey: .page)
        }
        private enum Keys: String, CodingKey { case page }
    }

    private struct Box: Encodable {
        let value: Encodable
        init(_ value: Encodable) { self.value = value }
        func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
    }
}

/// A task delegate that only reports bytes sent; the certificate pin stays with the session's `PinningDelegate`.
private final class UploadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let report: @Sendable (Double) -> Void
    init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        report(Double(totalBytesSent) / Double(totalBytesExpectedToSend))
    }
}
