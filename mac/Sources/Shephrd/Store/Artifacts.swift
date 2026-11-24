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
        do {
            artifacts[workspaceId] = try await api.send([Artifact].self, "GET", "artifacts", query: [URLQueryItem(name: "workspace", value: workspaceId)])
        } catch {
            artifactsLoadedAt[workspaceId] = nil
        }
    }

    /// `shephrd://artifact/<id>`: opens the viewer, reading the Workspace's list first when the id isn't known yet.
    func openArtifact(_ id: String) {
        if let a = artifact(id) { viewingArtifact = a; return }
        Task {
            for ws in workspaces { await loadArtifacts(ws.id, force: true) }
            if let a = artifact(id) { viewingArtifact = a } else { toast = "No artifact \(id)" }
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

    /// The artifact's page on the local server, for "Open in Browser" (served there under the same CSP and sandbox).
    /// Nil on a remote server: a browser can't send its token.
    func artifactBrowserURL(_ a: Artifact) -> URL? {
        guard !isRemote else { return nil }
        return URL(string: api.baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/artifacts/\(a.id)/")
    }
}
