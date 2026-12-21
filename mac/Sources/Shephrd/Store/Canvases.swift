import Foundation

/// Design canvases in the store: the per-Workspace lists (`GET /workspaces/:id/canvases`) and the in-app viewer
/// (`viewingCanvas`, `Views/Canvas/`). The list is read when the Workspace page shows it and after a viewer closes; the
/// server sends no events for canvases yet.
extension AppStore {
    func loadCanvases(_ workspaceId: String) async {
        guard !demo else { return }
        let generation = serverGeneration
        guard let list = try? await api.canvases(workspaceId: workspaceId), generation == serverGeneration else { return }
        canvases[workspaceId] = list.sorted { $0.updatedAt > $1.updatedAt }
    }

    func openCanvas(_ c: CanvasSummary) {
        leavingFigma { [weak self] in
            self?.viewingArtifact = nil
            self?.viewingPR = nil
            self?.viewingCanvas = CanvasRef(workspaceId: c.workspaceId, id: c.id, name: c.name)
        }
    }

    /// Creates an empty canvas and opens it.
    func createCanvas(workspaceId: String, name: String) async {
        do {
            let c = try await api.createCanvas(workspaceId: workspaceId, name: name)
            noteCanvasSaved(c)
            leavingFigma { [weak self] in
                self?.viewingArtifact = nil
                self?.viewingPR = nil
                self?.viewingCanvas = CanvasRef(workspaceId: c.workspaceId, id: c.id, name: c.name)
            }
        } catch {
            toast = "Couldn't create the canvas: \(error.localizedDescription)"
        }
    }

    /// A stored version (create or save): the list's row follows it.
    func noteCanvasSaved(_ c: DesignCanvas) {
        let row = CanvasSummary(id: c.id, workspaceId: c.workspaceId, name: c.name, version: c.version, nodeCount: c.nodeCount,
                                bytes: c.bytes, createdAt: c.createdAt, updatedAt: c.updatedAt, source: c.source)
        var list = canvases[c.workspaceId] ?? []
        list.removeAll { $0.id == c.id }
        list.append(row)
        canvases[c.workspaceId] = list.sorted { $0.updatedAt > $1.updatedAt }
    }

    func closeCanvas() {
        guard let c = viewingCanvas else { return }
        viewingCanvas = nil
        Task { await loadCanvases(c.workspaceId) }
    }
}
