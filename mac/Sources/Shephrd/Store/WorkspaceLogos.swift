import AppKit
import Foundation

/// Workspace logos (`Workspace.logo`, server `workspaces/logos.ts`): loaded once per URL into `logoImages`, so every
/// place that shows a Workspace (sidebar, header, tab strip) shares one image. A refetched logo has a new `?v=` URL.
extension AppStore {
    /// The Workspace's logo, or nil while there is none (or it is still loading): callers draw the monogram then.
    func logoImage(for ws: Workspace) -> NSImage? {
        guard let logo = ws.logo, logo.isFound, let url = logo.url else { return nil }
        if let image = logoImages[url] { return image }
        loadLogo(url)
        return nil
    }

    private func loadLogo(_ url: String) {
        guard !demo, !logoLoads.contains(url) else { return }
        logoLoads.insert(url)
        Task {
            // A failed load stays in `logoLoads`: the monogram shows until the URL changes (a refetch) or the app restarts.
            guard let data = try? await api.logo(url), let image = NSImage(data: data) else { return }
            logoImages[url] = image
        }
    }

    /// "Refetch logo": the server runs the Workspace's logo run again; the result arrives with the next `state`.
    func refetchLogo(_ ws: Workspace) {
        if demo { toast = "Looking for \(ws.displayName)'s logo (demo)"; return }
        Task {
            do {
                try await api.raw("POST", "workspaces/\(ws.id)/logo/refetch")
                toast = "Looking for \(ws.displayName)'s logo…"
            } catch {
                toast = "Couldn't refetch the logo: \(error.localizedDescription)"
            }
        }
    }
}

extension APIClient {
    /// `GET /workspaces/:id/logo?v=…`, from the same-origin path in `WorkspaceLogo.url`.
    func logo(_ path: String) async throws -> Data {
        guard let url = URL(string: path, relativeTo: baseURL)?.absoluteURL else { throw URLError(.badURL) }
        var req = URLRequest(url: url)
        req.timeoutInterval = APIClient.timeout
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError.http(status: http.statusCode, body: "")
        }
        return data
    }
}
