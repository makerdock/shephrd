import AppKit
import Foundation

/// The SF Symbol every artifact chip, row and button uses.
enum ArtifactGlyph {
    static let symbol = "doc.richtext"
}

/// HTML artifacts in the store: the per-Workspace lists (`GET /artifacts?workspace=`, kept current by `artifact` events),
/// the in-app viewer sheet (`viewingArtifact`), and the native fetch its `ArtifactSchemeHandler` uses.
extension AppStore {
    /// An artifact by id, from any loaded Workspace.
    func artifact(_ id: String) -> Artifact? {
        for list in artifacts.values { if let a = list.first(where: { $0.id == id }) { return a } }
        return nil
    }

    /// A Project's artifacts, newest first.
    func artifacts(for o: Orchestrator) -> [Artifact] {
        (artifacts[o.workspaceId] ?? []).filter { $0.orchestratorId == o.id }
    }

    func upsertArtifact(_ a: Artifact) {
        var list = artifacts[a.workspaceId] ?? []
        list.removeAll { $0.id == a.id }
        list.append(a)
        list.sort { $0.updatedAt > $1.updatedAt }
        artifacts[a.workspaceId] = list
        if viewingArtifact?.id == a.id { viewingArtifact = a }
    }

    /// Reads a Workspace's list, at most every 30 s unless `force` (the SSE stream keeps it current meanwhile).
    func loadArtifacts(_ workspaceId: String, force: Bool = false) async {
        guard !demo else { return }
        if !force, let at = artifactsLoadedAt[workspaceId], Date().timeIntervalSince(at) < 30 { return }
        artifactsLoadedAt[workspaceId] = Date()
        let generation = serverGeneration
        do {
            let list = try await api.send([Artifact].self, "GET", "artifacts", query: [URLQueryItem(name: "workspace", value: workspaceId)])
            guard generation == serverGeneration else { return }
            artifacts[workspaceId] = list
        } catch {
            guard generation == serverGeneration else { return }
            artifactsLoadedAt[workspaceId] = nil
        }
    }

    /// The lists already read, read again (an event stream reconnect).
    func reloadArtifacts() async {
        for ws in Array(artifacts.keys) { await loadArtifacts(ws, force: true) }
    }

    /// Opens the viewer (a row, a chip, `shephrd://artifact/<id>`) on the artifact's current version: the viewer ties a plan's
    /// decision to the version it opened, so its Workspace's list is read first (every list when the id isn't known yet).
    /// The cached record is used only when that read fails.
    func openArtifact(_ id: String) {
        if demo, let a = artifact(id) { leavingFigma { [weak self] in self?.viewingArtifact = a }; return }
        openingArtifact = id
        let generation = serverGeneration
        Task {
            if let known = artifact(id) {
                await loadArtifacts(known.workspaceId, force: true)
            } else {
                for ws in workspaces { await loadArtifacts(ws.id, force: true) }
            }
            // Another artifact was opened, or the server switched, meanwhile.
            guard openingArtifact == id, generation == serverGeneration else { return }
            openingArtifact = nil
            if let a = artifact(id) { leavingFigma { [weak self] in self?.viewingArtifact = a } } else { toast = "No artifact \(id)" }
        }
    }

    /// The viewer's fetch: the artifact's files from the active server (GETs need no `X-Shephrd` header). It goes
    /// through `api.fetch`, so a remote server gets the bearer token over the pinned session, and no `Origin` (WebKit
    /// never loads the server URL itself: the scheme handler hands it these bytes).
    nonisolated static func artifactFetch(api: APIClient) -> ArtifactSchemeHandler.Fetch {
        { path in
            let base = api.baseURL
            guard let url = URL(string: base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/" + path) else {
                throw URLError(.badURL)
            }
            return try await api.fetch(url)
        }
    }

    /// The quick actions for the viewer's bar (`GET /artifact-actions/:id`): the publisher's, or ones the server generates
    /// once per version (the first call can take a few seconds). Empty on any failure: the bar then shows none.
    func artifactActions(_ a: Artifact) async -> [ArtifactAction] {
        if demo { return a.suggestedActions ?? [] }
        let r = try? await api.send(ArtifactActions.self, "GET", "artifact-actions/\(a.id)", timeout: APIClient.slowTimeout)
        return r?.version == a.version ? r?.actions ?? [] : []
    }

    /// Runs action `index` (`POST /artifact-actions/:id`): the server sends its prompt to the artifact's owner, the
    /// publishing Session or the Workspace agent. Returns whether it went; the toast says where.
    func runArtifactAction(_ a: Artifact, index: Int, label: String) async -> Bool {
        if demo { toast = "Sent “\(label)” (demo)"; return true }
        do {
            let r = try await api.send(RunArtifactActionResult.self, "POST", "artifact-actions/\(a.id)",
                                       body: RunArtifactActionRequest(index: index, version: a.version))
            toast = "Sent “\(label)” to \(r.name)"
            return true
        } catch {
            report(error)
            return false
        }
    }

    /// The artifact's page on the local server, for "Open in Browser" (served there under the same CSP and sandbox).
    /// Nil on a remote server: a browser can't send its token.
    func artifactBrowserURL(_ a: Artifact) -> URL? {
        guard !isRemote else { return nil }
        return URL(string: api.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/artifacts/\(a.id)/")
    }
}
