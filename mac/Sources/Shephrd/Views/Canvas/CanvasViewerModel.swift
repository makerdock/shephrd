import AppKit
import Foundation

/// The canvas routes the viewer uses (`docs/API.md` "Canvases"); `APIClient` is the real one, tests bring a fake.
@MainActor
protocol CanvasService {
    func canvas(workspaceId: String, id: String) async throws -> DesignCanvas
    /// `PUT`: compare-and-swap on `baseVersion`. A stale one throws `CanvasSaveError.conflict`.
    func save(workspaceId: String, id: String, baseVersion: Int, scene: CanvasScene) async throws -> DesignCanvas
    /// `GET …/:cid/assets/:hash`: the stored bytes of a Figma image. `hash` is 64 lowercase hex characters.
    func asset(workspaceId: String, id: String, hash: String) async throws -> Data
}

enum CanvasSaveError: Error, Equatable {
    /// 409: someone else saved first; `currentVersion` is the server's.
    case conflict(currentVersion: Int)
}

extension APIClient: CanvasService {
    func canvas(workspaceId: String, id: String) async throws -> DesignCanvas {
        try await send(DesignCanvas.self, "GET", "workspaces/\(workspaceId)/canvases/\(id)")
    }

    func save(workspaceId: String, id: String, baseVersion: Int, scene: CanvasScene) async throws -> DesignCanvas {
        do {
            return try await send(DesignCanvas.self, "PUT", "workspaces/\(workspaceId)/canvases/\(id)",
                                  body: SaveCanvasRequest(baseVersion: baseVersion, scene: scene, name: nil))
        } catch APIClient.APIError.http(let status, let body) where status == 409 {
            let current = (try? JSONDecoder().decode(CanvasConflict.self, from: Data(body.utf8)))?.currentVersion
            guard let current else { throw APIClient.APIError.http(status: status, body: body) }
            throw CanvasSaveError.conflict(currentVersion: current)
        }
    }

    func asset(workspaceId: String, id: String, hash: String) async throws -> Data {
        guard CanvasMessage.isAssetHash(hash) else { throw URLError(.badURL) }
        return try await raw("GET", "workspaces/\(workspaceId)/canvases/\(id)/assets/\(hash)")
    }

    func canvases(workspaceId: String) async throws -> [CanvasSummary] {
        try await send([CanvasSummary].self, "GET", "workspaces/\(workspaceId)/canvases")
    }

    func createCanvas(workspaceId: String, name: String) async throws -> DesignCanvas {
        try await send(DesignCanvas.self, "POST", "workspaces/\(workspaceId)/canvases", body: CreateCanvasRequest(name: name, scene: nil))
    }
}

/// The canvas the in-app viewer shows (`AppStore.viewingCanvas`).
struct CanvasRef: Hashable, Identifiable {
    var workspaceId: String
    var id: String
    var name: String
}

/// One open canvas: loads it, hands it to the page, saves what the page sends (autosave, compare-and-swap on the version it
/// holds) and handles "changed elsewhere". The page debounces its own saves (600 ms after the last edit); the model keeps one
/// save in flight and, meanwhile, only the newest scene, so saves never overlap and a stale base is never sent.
@MainActor
@Observable
final class CanvasViewerModel {
    enum Status: Equatable {
        case loading
        case ready
        case saving
        case saved
        /// The server has a newer version than the one this page was loaded from (409). Autosave is held until a choice.
        case conflict(currentVersion: Int)
        /// A save failed (offline, 5xx). The scene is kept and goes with the next edit or Retry.
        case saveFailed(String)
        case loadFailed(String)
    }

    let ref: CanvasRef
    let browser: CanvasBrowser
    private(set) var status: Status = .loading
    private(set) var selectionCount = 0
    /// The selected node ids (at most 200, as the page sends them): the Layers list highlights them.
    private(set) var selectedIds: [String] = []
    /// The newest scene the page holds (loaded, or its last save): the file panel's Layers list reads it. `sceneRevision` counts changes.
    private(set) var scene: CanvasScene?
    private(set) var sceneRevision = 0
    /// The server version the page's scene is based on.
    private(set) var version = 0
    /// A page-side error worth showing (the page posts at most 5).
    private(set) var pageError: String?
    /// Figma images the server could not give (404, offline): the page keeps a grey placeholder for them.
    private(set) var assetsFailed = 0
    @ObservationIgnored private var assetsAsked = Set<String>()
    /// The wait before the one retry of a failed image (tests shorten it).
    @ObservationIgnored var backoff: Duration = .seconds(2)
    @ObservationIgnored private let service: CanvasService
    @ObservationIgnored private var inFlight = false
    /// The newest scene not stored yet (also the one "Keep mine" saves).
    @ObservationIgnored private(set) var unsaved: CanvasScene?
    @ObservationIgnored private var dark = true
    /// Told after every stored version (the list's row).
    @ObservationIgnored var onSaved: (@MainActor (DesignCanvas) -> Void)?

    /// Created when a canvas is opened and never before: the web view (and the page's engine) costs nothing until then.
    init(ref: CanvasRef, service: CanvasService, browser: CanvasBrowser? = nil) {
        self.ref = ref
        self.service = service
        let browser = browser ?? CanvasBrowser()
        self.browser = browser
        browser.onMessage = { [weak self] in self?.handle($0) }
    }

    @ObservationIgnored private var pageNeedsScene = false
    @ObservationIgnored private var isFigmaCanvas = false

    /// Reloads the page itself (it failed to load or its process died); the scene is read and handed over again once it is ready.
    func reloadPage() {
        pageNeedsScene = true
        browser.reload()
    }

    /// Off-screen renders: the viewer in a given state.
    func showForSnapshot(status: Status, version: Int, selection: Int, scene: CanvasScene? = nil, selectedIds: [String] = []) {
        self.scene = scene
        self.selectedIds = selectedIds
        self.status = status
        self.version = version
        selectionCount = selection
    }

    func tearDown() { browser.tearDown() }

    func setDark(_ dark: Bool) {
        self.dark = dark
        browser.setTheme(dark: dark)
    }

    // MARK: Load

    /// Loads on first appearance only. A canvas already shown (or being edited) is not fetched again when its tab comes back.
    func loadIfNeeded() async {
        if scene == nil || { if case .loadFailed = status { return true }; return false }() { await load() }
    }

    func load() async {
        // Never replace edits the server doesn't have yet (a page that came up again after its process died): hand them back.
        if let mine = unsaved {
            scene = mine
            sceneRevision += 1
            browser.load(mine, version: version, figma: isFigmaCanvas)
            return
        }
        status = .loading
        do {
            let c = try await service.canvas(workspaceId: ref.workspaceId, id: ref.id)
            show(c)
            status = .ready
        } catch {
            // The tab was left while it loaded: not a failure; the next appearance loads it.
            if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
            status = .loadFailed(error.localizedDescription)
        }
    }

    private func show(_ c: DesignCanvas) {
        scene = c.scene
        sceneRevision += 1
        isFigmaCanvas = c.source?.isFigma == true
        browser.caps = isFigmaCanvas ? .figma : .standard
        assetsAsked = []
        assetsFailed = 0
        version = c.version
        unsaved = nil
        browser.load(c.scene, version: c.version, figma: c.source?.isFigma == true)
    }

    // MARK: Page → app

    func handle(_ m: CanvasMessage) {
        switch m {
        case .ready:
            // A page that came up again after `reloadPage` (the web process died): give it the scene it should have.
            if pageNeedsScene { pageNeedsScene = false; Task { await load() } }
            browser.setTheme(dark: dark)
        case .save(_, let scene):
            unsaved = scene
            self.scene = scene
            sceneRevision += 1
            if case .conflict = status { return }   // held until Reload / Keep mine
            Task { await flush() }
        case .selection(let count, let ids):
            selectionCount = count
            selectedIds = ids
        case .copy(let svg, let png):
            Self.copyToPasteboard(svg: svg, png: png)
        case .error(let message):
            pageError = message
        case .assets(let hashes):
            fetchAssets(hashes)
        }
    }

    /// Hands the page the images it asked for, four at a time, each once per load. A failed one stays a placeholder.
    private func fetchAssets(_ hashes: [String]) {
        let fresh = hashes.filter { assetsAsked.insert($0).inserted }
        guard !fresh.isEmpty else { return }
        let ref = ref, service = service, backoff = backoff
        Task { [weak self] in
            for batch in stride(from: 0, to: fresh.count, by: 4).map({ Array(fresh[$0..<min($0 + 4, fresh.count)]) }) {
                await withTaskGroup(of: (String, Data?).self) { group in
                    for hash in batch {
                        group.addTask { @MainActor in (hash, await Self.fetchAsset(service, ref, hash, backoff: backoff)) }
                    }
                    for await (hash, data) in group {
                        guard let self else { return }
                        if let data { self.browser.provideAsset(hash: hash, data: data) } else { self.assetsFailed += 1 }
                    }
                }
            }
        }
    }

    /// One try, then one more after `backoff` (a network blip, Figma's host busy); a second failure leaves the placeholder.
    private static func fetchAsset(_ service: CanvasService, _ ref: CanvasRef, _ hash: String, backoff: Duration) async -> Data? {
        if let d = try? await service.asset(workspaceId: ref.workspaceId, id: ref.id, hash: hash) { return d }
        try? await Task.sleep(for: backoff)
        return try? await service.asset(workspaceId: ref.workspaceId, id: ref.id, hash: hash)
    }

    /// Selects a node on the canvas and brings it into view.
    func reveal(_ nodeId: String) { browser.reveal(nodeId) }

    // MARK: Save

    /// Stores the newest unsaved scene, one request at a time, against the version this model holds.
    func flush() async {
        guard !inFlight else { return }
        inFlight = true
        defer { inFlight = false }
        while let scene = unsaved {
            if case .conflict = status { return }
            status = .saving
            do {
                let c = try await service.save(workspaceId: ref.workspaceId, id: ref.id, baseVersion: version, scene: scene)
                version = c.version
                // Edits that arrived during the request stay in `unsaved`; the page's own base moves on.
                if unsaved == scene { unsaved = nil }
                browser.saved(version: c.version)
                onSaved?(c)
                status = unsaved == nil ? .saved : .saving
            } catch CanvasSaveError.conflict(let current) {
                status = .conflict(currentVersion: current)
                return
            } catch {
                status = .saveFailed(error.localizedDescription)
                return
            }
        }
    }

    func retrySave() { Task { await flush() } }

    /// Edits the server doesn't have yet (a save pending, in flight, failed or held by a conflict).
    var hasUnsaved: Bool { unsaved != nil }

    /// Saves what is pending and waits for a save in flight. True when the server has everything; false when a save failed,
    /// is held by a conflict, or didn't finish within `timeout`.
    func settle(timeout: Duration = .seconds(8)) async -> Bool {
        let deadline = ContinuousClock.now + timeout
        while unsaved != nil {
            if case .conflict = status { return false }
            if inFlight {
                if ContinuousClock.now >= deadline { return false }
                try? await Task.sleep(for: .milliseconds(40))
                continue
            }
            await flush()
            if case .saveFailed = status { return unsaved == nil }
            if ContinuousClock.now >= deadline { return unsaved == nil }
        }
        return true
    }

    // MARK: "Changed elsewhere"

    /// Drops this page's unsaved changes and shows what the server has.
    func reloadTheirs() async {
        unsaved = nil
        await load()
    }

    /// Saves this page's scene over the server's newer version (a new version on top of theirs).
    func keepMine() async {
        guard case .conflict(let current) = status else { return }
        version = current
        status = .saving
        await flush()
    }

    // MARK: Copy

    nonisolated static let svgType = NSPasteboard.PasteboardType("public.svg-image")

    /// ⌘C / ⌘X in the page: the selection as SVG (and its text) and, when the page made one, a PNG.
    static func copyToPasteboard(svg: String, png: Data?, pasteboard: NSPasteboard = .general) {
        pasteboard.clearContents()
        pasteboard.setString(svg, forType: .string)
        pasteboard.setData(Data(svg.utf8), forType: svgType)
        if let png { pasteboard.setData(png, forType: .png) }
    }
}
