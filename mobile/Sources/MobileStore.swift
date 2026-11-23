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
