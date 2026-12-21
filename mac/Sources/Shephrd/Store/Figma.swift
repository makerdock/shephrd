import Foundation

/// The Figma routes the design workspace uses (`docs/API.md` "Figma"); `APIClient` is the real one, tests bring a fake. Every call
/// is to the server: the Mac never talks to Figma and never sees the token.
@MainActor
protocol FigmaService {
    func figmaStatus(check: Bool) async throws -> FigmaStatus
    func figmaFiles(workspaceId: String) async throws -> [FigmaFile]
    func linkFigmaFile(workspaceId: String, url: String) async throws -> FigmaFile
    /// Opening a file moves it to the top of Recent.
    func figmaFile(workspaceId: String, key: String) async throws -> FigmaFile
    func updateFigmaFile(workspaceId: String, key: String) async throws -> UpdateFigmaFileResult
    func importFigmaPage(workspaceId: String, key: String, pageId: String) async throws -> ImportFigmaPageResult
}

/// A Figma rate limit as the server reports it: a 429 with `{error, retryAfterSec}`.
struct FigmaRateLimited: Error, Equatable {
    var retryAfterSec: Int
}

extension APIClient: FigmaService {
    private func figmaPath(_ ws: String, _ tail: String = "") -> String { "workspaces/\(ws)/figma/files" + tail }

    /// A 429 becomes `FigmaRateLimited` (the body's `retryAfterSec`, else 60); everything else keeps the server's own text.
    private func figma<T: Decodable>(_ type: T.Type, _ method: String, _ path: String, body: Encodable? = nil, timeout: TimeInterval = APIClient.slowTimeout) async throws -> T {
        do {
            return try await send(type, method, path, body: body, timeout: timeout)
        } catch APIClient.APIError.http(let status, let text) where status == 429 {
            let obj = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
            throw FigmaRateLimited(retryAfterSec: max(1, (obj?["retryAfterSec"] as? Int) ?? 60))
        }
    }

    func figmaStatus(check: Bool) async throws -> FigmaStatus {
        try await send(FigmaStatus.self, "GET", "figma/status" + (check ? "?check=1" : ""))
    }
    func figmaFiles(workspaceId: String) async throws -> [FigmaFile] {
        try await send([FigmaFile].self, "GET", figmaPath(workspaceId))
    }
    func linkFigmaFile(workspaceId: String, url: String) async throws -> FigmaFile {
        try await figma(FigmaFile.self, "POST", figmaPath(workspaceId), body: LinkFigmaFileRequest(url: url))
    }
    func figmaFile(workspaceId: String, key: String) async throws -> FigmaFile {
        try await send(FigmaFile.self, "GET", figmaPath(workspaceId, "/\(key)"))
    }
    func updateFigmaFile(workspaceId: String, key: String) async throws -> UpdateFigmaFileResult {
        try await figma(UpdateFigmaFileResult.self, "POST", figmaPath(workspaceId, "/\(key)/update"), timeout: 300)
    }
    func importFigmaPage(workspaceId: String, key: String, pageId: String) async throws -> ImportFigmaPageResult {
        try await figma(ImportFigmaPageResult.self, "POST", figmaPath(workspaceId, "/\(key)/pages/\(pageId)/import"), timeout: 300)
    }
}

/// The design workspace the Mac shows for a Workspace (`AppStore.viewingFigma`): its Files grid, and optionally the file and page to open.
/// The design view's leave guard: runs `proceed` when it is fine to leave, `cancel` when the user chose "Keep editing".
typealias FigmaLeaveGuard = (_ proceed: @escaping () -> Void, _ cancel: @escaping () -> Void) -> Void

struct FigmaRef: Hashable, Identifiable {
    var workspaceId: String
    var fileKey: String?
    var pageId: String?
    var id: String { "\(workspaceId)/\(fileKey ?? "")/\(pageId ?? "")" }
}

extension AppStore {
    /// Opens the design workspace (the Files grid; with `fileKey`/`pageId` straight into a page). Replacing another open file or page
    /// leaves it first, so edits not stored yet are saved or asked about.
    func openFigma(workspaceId: String, fileKey: String? = nil, pageId: String? = nil) {
        let ref = FigmaRef(workspaceId: workspaceId, fileKey: fileKey, pageId: pageId)
        if let open = viewingFigma, open != ref, let guardLeave = figmaLeaveGuard {
            guardLeave({ [weak self] in self?.showFigma(ref) }, {})
            return
        }
        showFigma(ref)
    }

    private func showFigma(_ ref: FigmaRef) {
        figmaBaseline = NavSnapshot(self)
        viewingArtifact = nil
        viewingPR = nil
        viewingCanvas = nil
        viewingFigma = ref
    }

    /// A canvas row: a Figma page opens in the design workspace, anything else in the plain viewer.
    func openCanvasOrFigma(_ c: CanvasSummary) {
        if let s = c.source, s.isFigma { openFigma(workspaceId: c.workspaceId, fileKey: s.fileKey, pageId: s.pageId) } else { openCanvas(c) }
    }

    /// Leaves the design workspace. Through the view's guard (edits the server doesn't have are saved first, or asked about)
    /// unless `force`, which is what the guard itself calls once it is satisfied.
    func closeFigma(force: Bool = false) {
        guard let f = viewingFigma else { return }
        if !force, let guardLeave = figmaLeaveGuard {
            // It is called after a navigation changed the selection (the sidebar, a tab): "Keep editing" puts that back.
            guardLeave({ [weak self] in self?.closeFigma(force: true) }, { [weak self] in self?.restoreFigmaNavigation() })
            return
        }
        viewingFigma = nil
        Task { await loadCanvases(f.workspaceId) }
    }

    /// Opens a reader (artifact, PR, canvas) over the design view: asks the view's guard first and only then changes anything, so
    /// "Keep editing" leaves the page, the sidebar highlight and the side chat exactly as they were. `go` sets the reader's state.
    func leavingFigma(then go: @escaping () -> Void) {
        guard viewingFigma != nil, let guardLeave = figmaLeaveGuard else { go(); return }
        guardLeave({ [weak self] in self?.closeFigma(force: true); go() }, {})
    }

    /// "Keep editing" after a navigation that had already happened (a sidebar row, a tab, ⌘-arrows set the selection before the view
    /// could ask): puts the selection and the readers back as they were when the design view opened.
    func restoreFigmaNavigation() {
        guard let b = figmaBaseline else { return }
        b.restore(self)
    }
}

/// What the sidebar highlight and the page area showed when the design view opened.
@MainActor
struct NavSnapshot {
    var workspaceId: String?
    var tab: TabSelection?
    var overview: Bool
    var machines: Bool
    var ideaId: String?

    init(_ s: AppStore) {
        workspaceId = s.selectedWorkspaceId
        tab = s.selectedWorkspace.flatMap { s.tabByWorkspace[$0.id] }
        overview = s.showOverview
        machines = s.showMachines
        ideaId = s.selectedIdeaId
    }

    /// Order matters: the Workspace first (it may leave the Overview), then the Overview (it clears the idea and Machines).
    func restore(_ s: AppStore) {
        if s.selectedWorkspaceId != workspaceId { s.selectedWorkspaceId = workspaceId }
        if let ws = workspaceId, let tab, s.tabByWorkspace[ws] != tab { s.tabByWorkspace[ws] = tab }
        if s.showOverview != overview { s.showOverview = overview }
        if s.selectedIdeaId != ideaId { s.selectedIdeaId = ideaId }
        if s.showMachines != machines { s.showMachines = machines }
        s.viewingArtifact = nil
        s.viewingPR = nil
        s.viewingCanvas = nil
    }
}
