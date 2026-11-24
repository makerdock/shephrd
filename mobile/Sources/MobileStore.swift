import Foundation
import Observation

/// Everything the phone shows, kept live from the Mac: `GET /api/state` once, then `GET /api/events` (SSE), reconnecting
/// with backoff. The Workspace agent's chat is `GET /workspaces/:id/agent` plus `messages` events for pane `agent:<id>`.
@MainActor @Observable
final class MobileStore {
    private(set) var connection: Connection?
    private(set) var state: FleetState?
    /// The event stream is up.
    private(set) var live = false
    var error: String?
    /// Workspace agent chats by Workspace id, oldest first.
    private(set) var chats: [String: [ChatMessage]] = [:]
    private(set) var agents: [String: WorkspaceAgentState] = [:]
    /// Messages sent from this phone that haven't come back in the transcript yet.
    private(set) var sending: [String: [String]] = [:]
    /// Plan artifacts by Workspace id (`GET /workspaces/:id/artifacts`, then `artifact` events), and their text by id.
    private(set) var artifacts: [String: [Artifact]] = [:]
    private(set) var artifactContent: [String: ArtifactContent] = [:]
    /// The artifact whose approve / request-changes is in flight.
    private(set) var reviewing: String?
    /// A pairing link the app was opened with (camera → QR code), waiting for the user to confirm.
    var pendingLink: PairLink?

    private var client: LanClient?
    private var stream: Task<Void, Never>?

    init() {
        if let saved = ConnectionStore.load() {
            connection = saved
            connect()
        }
    }

    var workspaces: [Workspace] { state?.workspaces ?? [] }

    func workspace(_ id: String) -> Workspace? { workspaces.first { $0.id == id } }

    // MARK: Pairing

    func open(_ url: URL) {
        if let link = PairLink(url) { pendingLink = link }
    }

    func pair(_ link: PairLink, deviceName: String) async throws {
        let unpaired = LanClient(base: link.url, fingerprint: link.fingerprint, token: nil)
        let reply = try await unpaired.pair(code: link.code, deviceName: deviceName)
        let c = Connection(url: link.url, fingerprint: link.fingerprint, token: reply.token, deviceId: reply.deviceId, expiresAt: reply.expiresAt)
        connection = c
        pendingLink = nil
        error = ConnectionStore.save(c) ? nil : "Couldn't save the pairing in the Keychain; you'll need to pair again after quitting."

        connect()
    }

    func unpair() {
        stream?.cancel()
        stream = nil
        client = nil
        ConnectionStore.clear()
        connection = nil
        state = nil
        chats = [:]
        agents = [:]
        artifacts = [:]
        artifactContent = [:]
        live = false
    }

    // MARK: Live state

    private func connect() {
        guard let connection else { return }
        let client = LanClient(connection)
        self.client = client
        stream?.cancel()
        stream = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                do {
                    let s = try await client.state()
                    self?.state = s
                    self?.error = nil
                    for try await ev in client.events() {
                        self?.live = true
                        delay = 1
                        self?.apply(ev)
                    }
                } catch LanClient.Failure.unauthorized {
                    self?.live = false
                    self?.error = LanClient.Failure.unauthorized.errorDescription
                    return
                } catch is CancellationError {
                    return
                } catch {
                    self?.error = "Can't reach your Mac: \(error.localizedDescription)"
                }
                self?.live = false
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 15)
            }
        }
    }

    func refresh() async {
        guard let client else { return }
        do {
            state = try await client.state()
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func apply(_ ev: ServerEvent) {
        switch ev {
        case .state(let s):
            state = s
        case .workspaceAgent(let a):
            agents[a.workspaceId] = a
        case .messages(let paneIds, _, let messages):
            for pane in paneIds where pane.hasPrefix("agent:") {
                upsert(String(pane.dropFirst("agent:".count)), messages)
            }
        case .artifact(let a):
            upsert(a)
            // The reader is open on an older version: read the new text.
            if let c = artifactContent[a.id], c.artifact.commit != a.commit || c.artifact.updatedAt < a.updatedAt {
                Task { await loadArtifact(a.id) }
            }
        default:
            break
        }
    }

    private func upsert(_ workspaceId: String, _ incoming: [ChatMessage]) {
        guard chats[workspaceId] != nil else { return } // not opened on the phone yet: it's read in full when opened
        var list = chats[workspaceId] ?? []
        for m in incoming {
            if let i = list.firstIndex(where: { $0.id == m.id }) { list[i] = m } else { list.append(m) }
            if m.role == .user, var pending = sending[workspaceId], let i = pending.firstIndex(where: { m.text.contains($0) }) {
                pending.remove(at: i)
                sending[workspaceId] = pending
            }
        }
        list.sort { $0.ts < $1.ts }
        chats[workspaceId] = list
    }

    // MARK: Plan artifacts

    /// Open ones first (awaiting approval, changes requested, draft), then the rest; newest first within each. No archived ones.
    func artifactList(_ workspaceId: String) -> [Artifact] {
        let order: [ArtifactStatus] = [.awaitingApproval, .changesRequested, .draft, .approved, .rejected, .superseded, .unknown]
        return (artifacts[workspaceId] ?? []).filter { $0.archivedAt == nil }.sorted {
            let a = order.firstIndex(of: $0.status) ?? 9, b = order.firstIndex(of: $1.status) ?? 9
            return a != b ? a < b : $0.updatedAt > $1.updatedAt
        }
    }

    func artifact(_ id: String) -> Artifact? {
        artifactContent[id]?.artifact ?? artifacts.values.lazy.flatMap { $0 }.first { $0.id == id }
    }

    func loadArtifacts(_ workspaceId: String) async {
        guard let client else { return }
        do { artifacts[workspaceId] = try await client.artifacts(workspaceId) } catch { self.error = error.localizedDescription }
    }

    func loadArtifact(_ id: String) async {
        guard let client else { return }
        do {
            let c = try await client.artifact(id)
            artifactContent[id] = c
            upsert(c.artifact)
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Approve (comment optional) or request changes (comment required). Both are sent to the owning Session by the Mac.
    /// Returns who was told, for the confirmation line; nil on failure.
    func review(_ id: String, approve: Bool, comment: String) async -> String? {
        guard let client else { return nil }
        let text = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        reviewing = id
        defer { reviewing = nil }
        do {
            let r = approve
                ? try await client.approveArtifact(id, comment: text.isEmpty ? nil : text)
                : try await client.requestArtifactChanges(id, comment: text)
            upsert(r.artifact)
            artifactContent[id]?.artifact = r.artifact
            switch r.delivered {
            case "session"?: return "Sent to \(r.artifact.ownerName ?? "its session")"
            case "workspace-agent"?: return "Its session is closed, so the Workspace agent was told"
            default: return "Done"
            }
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }

    private func upsert(_ a: Artifact) {
        var list = artifacts[a.workspaceId] ?? []
        if let i = list.firstIndex(where: { $0.id == a.id }) { list[i] = a } else { list.insert(a, at: 0) }
        artifacts[a.workspaceId] = list
    }

    // MARK: Workspace agent chat

    func loadChat(_ workspaceId: String) async {
        guard let client else { return }
        do {
            let reply = try await client.workspaceAgent(workspaceId)
            agents[workspaceId] = reply.agent
            if case .transcript(_, let messages) = reply.content {
                chats[workspaceId] = messages.sorted { $0.ts < $1.ts }
            } else {
                chats[workspaceId] = []
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    // MARK: Opening Workspaces

    func knownWorkspaces() async throws -> KnownWorkspaces {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        return try await client.knownWorkspaces()
    }

    /// Opens a Workspace on the Mac and waits for it to be in `state`, so the caller can select it.
    func openWorkspace(root: String) async throws -> String {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        let result = try await client.openWorkspace(root: root)
        state = try await client.state()
        return result.workspaceId
    }

    /// Bytes for an image the Mac serves (`ProjectIcon`'s logo seam); nil when unavailable, so the caller keeps its fallback.
    func imageData(_ url: URL) async -> Data? {
        try? await client?.data(url)
    }

    func send(_ workspaceId: String, text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let client, !text.isEmpty else { return }
        sending[workspaceId, default: []].append(text)
        do {
            try await client.sendToWorkspaceAgent(workspaceId, text: text)
        } catch {
            sending[workspaceId]?.removeAll { $0 == text }
            self.error = error.localizedDescription
        }
    }
}
