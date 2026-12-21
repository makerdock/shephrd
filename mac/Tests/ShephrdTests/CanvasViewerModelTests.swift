import WebKit
import XCTest
@testable import Shephrd

/// A server that keeps one canvas and answers saves like `PUT /workspaces/:id/canvases/:cid` (compare-and-swap).
@MainActor
private final class FakeCanvasService: CanvasService {
    var stored: DesignCanvas
    var saves: [(base: Int, scene: CanvasScene)] = []
    var failNext: (any Error)?
    /// Every save fails (offline) until cleared.
    var failAlways: (any Error)?
    /// Held saves: each waits until the test releases it (to put edits in flight).
    var gate: [CheckedContinuation<Void, Never>] = []
    var holdSaves = false
    var assets: [String: Data] = [:]
    var assetCalls: [String] = []
    var canvasCalls = 0

    init(version: Int = 3, nodes: [CanvasNode] = []) {
        stored = DesignCanvas(id: "cnv-0123456789ab", workspaceId: "w1", name: "Home", version: version, nodeCount: nodes.count, bytes: 10,
                              createdAt: 1, updatedAt: 2, scene: CanvasScene(nodes: nodes))
    }

    func canvas(workspaceId: String, id: String) async throws -> DesignCanvas { canvasCalls += 1; return stored }

    func save(workspaceId: String, id: String, baseVersion: Int, scene: CanvasScene) async throws -> DesignCanvas {
        saves.append((baseVersion, scene))
        if holdSaves { await withCheckedContinuation { gate.append($0) } }
        if let e = failAlways { throw e }
        if let e = failNext { failNext = nil; throw e }
        guard baseVersion == stored.version else { throw CanvasSaveError.conflict(currentVersion: stored.version) }
        stored.version += 1
        stored.scene = scene
        stored.nodeCount = scene.nodes.count
        return stored
    }

    func asset(workspaceId: String, id: String, hash: String) async throws -> Data {
        assetCalls.append(hash)
        guard let d = assets[hash] else { throw URLError(.fileDoesNotExist) }
        return d
    }

    /// Somebody else saves.
    func saveElsewhere(_ scene: CanvasScene) { stored.version += 1; stored.scene = scene }
    func release() { gate.removeFirst().resume() }
}

@MainActor
final class CanvasViewerModelTests: XCTestCase {
    private func scene(_ names: String...) -> CanvasScene {
        CanvasScene(nodes: names.map { CanvasNode(id: $0, type: .rect, name: $0, x: 0, y: 0, w: 1, h: 1, parentId: nil, props: [:]) })
    }

    private func make(_ service: FakeCanvasService) -> CanvasViewerModel {
        CanvasViewerModel(ref: CanvasRef(workspaceId: "w1", id: service.stored.id, name: "Home"), service: service,
                          browser: CanvasBrowser(directory: nil, persistent: false))
    }

    private func settle() async { for _ in 0..<20 { await Task.yield() } ; try? await Task.sleep(nanoseconds: 20_000_000) }

    func testLoadsTheCanvasAndItsVersion() async {
        let s = FakeCanvasService(version: 3, nodes: scene("a").nodes)
        let m = make(s)
        XCTAssertEqual(m.status, .loading)
        await m.load()
        XCTAssertEqual(m.status, .ready)
        XCTAssertEqual(m.version, 3)
    }

    func testAFigmaCanvasGetsTheLargerCapsAndItsImagesOnRequest() async {
        let h1 = String(repeating: "a", count: 64), h2 = String(repeating: "b", count: 64)
        let s = FakeCanvasService(version: 2)
        s.stored.source = CanvasSource(kind: "figma", fileKey: "K", pageId: "0:1", fileVersion: "v1")
        s.assets[h1] = Data([0x89, 0x50])
        let m = make(s)
        m.backoff = .milliseconds(5)
        XCTAssertEqual(m.browser.caps, .standard)
        await m.load()
        XCTAssertEqual(m.browser.caps, .figma)
        m.handle(.assets(hashes: [h1, h2]))
        await settle()
        XCTAssertEqual(Set(s.assetCalls), [h1, h2])
        XCTAssertEqual(s.assetCalls.filter { $0 == h2 }.count, 2, "a failed image is tried once more after a backoff")
        XCTAssertEqual(m.assetsFailed, 1, "the missing one stays a placeholder and is counted")
        m.handle(.assets(hashes: [h1]))
        await settle()
        XCTAssertEqual(s.assetCalls.count, 3, "each hash is asked of the page once per load (the retry is the only repeat)")
    }

    func testAHandMadeCanvasKeepsTheStandardCaps() async {
        let s = FakeCanvasService(version: 1)
        let m = make(s)
        m.browser.caps = .figma
        await m.load()
        XCTAssertEqual(m.browser.caps, .standard)
    }

    /// A tab that comes back is not downloaded again, and an edit the server doesn't have yet survives it.
    func testReappearingDoesNotFetchAgainAndKeepsAnUnsavedEdit() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.loadIfNeeded()
        await m.loadIfNeeded()
        XCTAssertEqual(s.canvasCalls, 1, "the second appearance reuses the loaded model")
        s.failNext = URLError(.notConnectedToInternet)
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        XCTAssertNotNil(m.unsaved)
        await m.loadIfNeeded()
        await m.load()   // even an explicit load (the page came up again) hands the edit back instead of fetching
        XCTAssertEqual(s.canvasCalls, 1)
        XCTAssertEqual(m.scene?.nodes.map(\.id), ["mine"])
        XCTAssertNotNil(m.unsaved)
    }

    func testReloadTheirsFetchesAgain() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        XCTAssertEqual(s.canvasCalls, 1)
        await m.reloadTheirs()
        XCTAssertEqual(s.canvasCalls, 2)
    }

    /// Close a tab, Update a page or leave the design view: edits are stored first, and only edits that cannot be are asked about.
    func testSettleStoresAPendingEditAndReportsOneThatCannotBeStored() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        s.holdSaves = true
        m.handle(.save(baseVersion: 3, scene: scene("a")))
        await settle()
        let waiting = Task { await m.settle() }
        await settle()
        s.release()
        let stored = await waiting.value
        XCTAssertTrue(stored, "a save in flight is waited for")
        XCTAssertFalse(m.hasUnsaved)
        XCTAssertEqual(s.saves.count, 1)

        s.holdSaves = false
        s.failAlways = URLError(.notConnectedToInternet)
        m.handle(.save(baseVersion: 4, scene: scene("a", "b")))
        let again = await m.settle()
        XCTAssertFalse(again, "offline: the edit is still not on the server")
        XCTAssertTrue(m.hasUnsaved)
    }

    func testTheCacheNamesPagesWithEditsThatCouldNotBeStored() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        let cache = CanvasModelCache()
        _ = cache.model("A#0") { m }
        let clean = await cache.settleAll()
        XCTAssertTrue(clean.isEmpty)
        s.failAlways = URLError(.notConnectedToInternet)
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        let names = await cache.settleAll()
        XCTAssertEqual(names, ["Home"], "the user is asked before this one is dropped")
        s.failAlways = nil
        let ok = await cache.settleAll()
        XCTAssertTrue(ok.isEmpty, "a retry that works stores it, and nothing is asked")
        XCTAssertEqual(s.stored.scene.nodes.map(\.id), ["mine"])
    }

    /// Every way out of the design view (the sidebar, another reader, another file): a failing save keeps the edit and asks.
    private func guardedStore(_ s: FakeCanvasService) async -> (store: AppStore, asked: () -> [String]?, discard: () -> Void) {
        let m = make(s)
        await m.load()
        let cache = CanvasModelCache()
        _ = cache.model("A#0") { m }
        let store = AppStore(demo: true)
        store.viewingFigma = FigmaRef(workspaceId: "w1", fileKey: "K1", pageId: nil)
        var asked: [String]?
        var proceed: (() -> Void)?
        store.figmaLeaveGuard = { go, _ in cache.leave(nil, go, ask: { names, p in asked = names; proceed = p }) }
        s.failAlways = URLError(.notConnectedToInternet)
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        return (store, { asked }, { proceed?() })
    }

    func testLeavingTheDesignViewWithAnEditThatCannotBeSavedAsksFirst() async {
        // closeFigma() is what the sidebar (a route change), opening an artifact, a PR or another canvas all call.
        let s = FakeCanvasService(version: 3)
        let g = await guardedStore(s)
        g.store.closeFigma()
        await settle(); await settle()
        XCTAssertNotNil(g.store.viewingFigma, "still in the design view: the edit is not on the server")
        XCTAssertEqual(g.asked(), ["Home"])
        g.discard()
        XCTAssertNil(g.store.viewingFigma, "Discard leaves")
    }

    func testOpeningAnotherFileAsksFirstToo() async {
        let s = FakeCanvasService(version: 3)
        let g = await guardedStore(s)
        g.store.openFigma(workspaceId: "w1", fileKey: "K2", pageId: "0:1")
        await settle(); await settle()
        XCTAssertEqual(g.store.viewingFigma?.fileKey, "K1", "the open file stays until the question is answered")
        XCTAssertEqual(g.asked(), ["Home"])
        g.discard()
        XCTAssertEqual(g.store.viewingFigma?.fileKey, "K2")
    }

    func testLeavingWhenTheEditIsStoredDoesNotAsk() async {
        let s = FakeCanvasService(version: 3)
        let g = await guardedStore(s)
        s.failAlways = nil   // back online: the guard saves it first
        g.store.closeFigma()
        await settle(); await settle()
        XCTAssertNil(g.asked(), "nothing to ask")
        XCTAssertNil(g.store.viewingFigma)
        XCTAssertEqual(s.stored.scene.nodes.map(\.id), ["mine"], "and the edit reached the server")
    }

    func testForcedCloseIsWhatTheGuardCallsSoItDoesNotAskTwice() async {
        let s = FakeCanvasService(version: 3)
        let g = await guardedStore(s)
        g.store.closeFigma(force: true)
        XCTAssertNil(g.store.viewingFigma)
        XCTAssertNil(g.asked())
    }

    /// Closing a clean tab must not ask about another page's edit, and a failed edit is never torn down unless discarded.
    func testTheGuardIsScopedToTheClosingTabsAndAFailedEditIsNeverTornDown() async {
        let bad = FakeCanvasService(version: 3)
        let good = FakeCanvasService(version: 3)
        let mBad = make(bad), mGood = make(good)
        await mBad.load(); await mGood.load()
        let cache = CanvasModelCache()
        _ = cache.model("BAD#0") { mBad }
        _ = cache.model("GOOD#0") { mGood }
        bad.failAlways = URLError(.notConnectedToInternet)
        mBad.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        var asked: [String]?
        var closed = false
        cache.leave(["GOOD#0"], { closed = true }, ask: { names, _ in asked = names })
        await settle(); await settle()
        XCTAssertTrue(closed, "closing the clean tab is not blocked by the other page's edit")
        XCTAssertNil(asked)
        // Dropping the failing page's model without the user's say-so parks it instead of tearing it down.
        cache.retain(["GOOD#0"])
        await settle(); await settle()
        XCTAssertTrue(mBad.hasUnsaved, "the edit is still held")
        XCTAssertNil(cache.existing("BAD#0"))
        // Asked about it, then Discard: allowed.
        var proceed: (() -> Void)?
        let cache2 = CanvasModelCache()
        _ = cache2.model("BAD#0") { mBad }
        cache2.leave(["BAD#0"], { closed = false }, ask: { names, p in asked = names; proceed = p })
        await settle(); await settle()
        XCTAssertEqual(asked, ["Home"])
        proceed?()
        XCTAssertFalse(closed)
    }

    /// The guard decides before a reader opens: "Keep editing" leaves the sidebar highlight, `viewingArtifact` and the page as they were.
    func testKeepEditingAfterOpeningAnArtifactChangesNothing() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        let cache = CanvasModelCache()
        _ = cache.model("A#0") { m }
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.showOverview = false
        store.select(workspace: "wA")
        store.openFigma(workspaceId: "wA", fileKey: "K1", pageId: nil)
        let sidebar = ShellRoute.sidebarSelection(store)
        var asked: [String]?
        var proceed: (() -> Void)?
        var cancel: (() -> Void)?
        store.figmaLeaveGuard = { go, no in cache.leave(nil, go, ask: { names, p in asked = names; proceed = p; cancel = no }) }
        s.failAlways = URLError(.notConnectedToInternet)
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        let a = Artifact(id: "art-a1b2c3d4e5f6", workspaceId: "wA", orchestratorId: nil, ownerName: nil, title: "Plan", kind: .plan, format: .html,
                         summary: nil, files: 1, bytes: 1, version: 1, createdAt: 0, updatedAt: 0, path: "/api/artifacts/art-a1b2c3d4e5f6/")
        store.artifacts["wA"] = [a]
        store.openArtifact(a.id)
        await settle(); await settle()
        XCTAssertEqual(asked, ["Home"])
        XCTAssertNil(store.viewingArtifact, "nothing opened under the question")
        XCTAssertNotNil(store.viewingFigma)
        XCTAssertEqual(ShellRoute.sidebarSelection(store), sidebar)
        cancel?()   // Keep editing
        XCTAssertNil(store.viewingArtifact)
        XCTAssertNotNil(store.viewingFigma, "still in the design view")
        XCTAssertFalse(store.readerOpen, "so the side chat is not hidden")
        // Discard goes through.
        store.openArtifact(a.id)
        await settle(); await settle()
        proceed?()
        XCTAssertEqual(store.viewingArtifact?.id, a.id)
        XCTAssertNil(store.viewingFigma)
    }

    /// A sidebar row sets the selection before the view can ask; "Keep editing" puts it back.
    func testKeepEditingAfterAnotherWorkspaceWasPickedRestoresTheSelection() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        let cache = CanvasModelCache()
        _ = cache.model("A#0") { m }
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.showOverview = false
        store.select(workspace: "wA")
        store.openFigma(workspaceId: "wA", fileKey: "K1", pageId: nil)
        var cancel: (() -> Void)?
        store.figmaLeaveGuard = { go, no in cache.leave(nil, go, ask: { _, _ in cancel = no }) }
        s.failAlways = URLError(.notConnectedToInternet)
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        store.select(workspace: "wB")      // the sidebar row
        store.closeFigma()                  // what the shell does on the route change
        await settle(); await settle()
        cancel?()
        XCTAssertEqual(store.selectedWorkspaceId, "wA")
        XCTAssertEqual(ShellRoute.sidebarSelection(store), "workspace:wA")
        XCTAssertNotNil(store.viewingFigma)
    }

    /// One page's Discard covers that page only: another failing page torn down within the 5 s still keeps its edit (parked, asked again).
    func testADiscardIsScopedToItsPage() async {
        let sa = FakeCanvasService(version: 3), sb = FakeCanvasService(version: 3)
        let ma = make(sa), mb = make(sb)
        await ma.load(); await mb.load()
        let cache = CanvasModelCache()
        _ = cache.model("A#0") { ma }
        _ = cache.model("B#0") { mb }
        sa.failAlways = URLError(.notConnectedToInternet)
        sb.failAlways = URLError(.notConnectedToInternet)
        ma.handle(.save(baseVersion: 3, scene: scene("a")))
        mb.handle(.save(baseVersion: 3, scene: scene("b")))
        await settle()
        var proceed: (() -> Void)?
        cache.leave(["A#0"], {}, ask: { _, p in proceed = p })
        await settle(); await settle()
        proceed?()
        XCTAssertEqual(Set(cache.discardApprovedUntil.keys), ["A#0"], "only the page that was asked about")
        // B goes away a moment later without its own answer.
        cache.retain([])
        await settle(); await settle()
        XCTAssertTrue(mb.hasUnsaved)
        XCTAssertEqual(cache.parked.count, 1, "B is parked, not torn down; A's Discard did not cover it")
        XCTAssertNil(cache.discardApprovedUntil["A#0"], "A's entry is cleared once A is gone")
    }

    func testTheCacheKeepsOneModelPerOpenPage() {
        let cache = CanvasModelCache()
        var made = 0
        func mk(_ id: String) -> CanvasViewerModel {
            made += 1
            return CanvasViewerModel(ref: CanvasRef(workspaceId: "w1", id: id, name: id), service: FakeCanvasService(),
                                     browser: CanvasBrowser(directory: nil, persistent: false))
        }
        let a1 = cache.model("A#0") { mk("A") }
        let b = cache.model("B#0") { mk("B") }
        let a2 = cache.model("A#0") { mk("A") }
        XCTAssertTrue(a1 === a2, "A, then B, then A: the same model")
        XCTAssertFalse(a1 === b)
        XCTAssertEqual(made, 2)
        cache.retain(["A#0"])
        XCTAssertNil(cache.existing("B#0"), "a closed tab's model is dropped")
        XCTAssertNotNil(cache.existing("A#0"))
        cache.retain(["A#1"])
        XCTAssertNil(cache.existing("A#0"), "an updated page (new revision) is loaded fresh")
    }

    func testAnEditIsSavedAgainstTheHeldVersionAndTheVersionAdvances() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        var told: [Int] = []
        m.onSaved = { told.append($0.version) }
        m.handle(.save(baseVersion: 3, scene: scene("a")))
        await settle()
        XCTAssertEqual(s.saves.map(\.base), [3])
        XCTAssertEqual(m.status, .saved)
        XCTAssertEqual(m.version, 4)
        XCTAssertEqual(told, [4])
        m.handle(.save(baseVersion: 4, scene: scene("a", "b")))
        await settle()
        XCTAssertEqual(s.saves.map(\.base), [3, 4])
    }

    func testEditsDuringASaveCollapseToTheNewestAndNeverOverlap() async {
        let s = FakeCanvasService(version: 1)
        s.holdSaves = true
        let m = make(s)
        await m.load()
        m.handle(.save(baseVersion: 1, scene: scene("a")))
        await settle()
        m.handle(.save(baseVersion: 1, scene: scene("a", "b")))
        m.handle(.save(baseVersion: 1, scene: scene("a", "b", "c")))
        await settle()
        XCTAssertEqual(s.saves.count, 1, "one request at a time")
        XCTAssertEqual(m.status, .saving)
        s.holdSaves = false
        s.release()
        await settle()
        XCTAssertEqual(s.saves.map(\.base), [1, 2], "the second goes against the version the first stored")
        XCTAssertEqual(s.saves.last?.scene.nodes.count, 3, "only the newest scene")
        XCTAssertEqual(m.status, .saved)
        XCTAssertNil(m.unsaved)
    }

    // MARK: 409: "changed elsewhere"

    func testAStaleSaveShowsChangedElsewhereAndHoldsAutosave() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        s.saveElsewhere(scene("theirs"))
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        XCTAssertEqual(m.status, .conflict(currentVersion: 4))
        XCTAssertEqual(s.stored.scene, scene("theirs"), "nothing was overwritten")
        let before = s.saves.count
        m.handle(.save(baseVersion: 3, scene: scene("mine", "more")))
        await settle()
        XCTAssertEqual(s.saves.count, before, "no autosave while the choice is open")
        XCTAssertEqual(m.status, .conflict(currentVersion: 4))
        XCTAssertEqual(CanvasViewer.chip(m.status).text, "Changed elsewhere")
    }

    func testReloadShowsTheirsAndDropsMine() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        s.saveElsewhere(scene("theirs"))
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        await m.reloadTheirs()
        XCTAssertEqual(m.status, .ready)
        XCTAssertEqual(m.version, 4)
        XCTAssertNil(m.unsaved)
        XCTAssertEqual(s.stored.scene, scene("theirs"))
        // Editing works again, against the new version.
        m.handle(.save(baseVersion: 4, scene: scene("theirs", "next")))
        await settle()
        XCTAssertEqual(s.saves.last?.base, 4)
        XCTAssertEqual(m.status, .saved)
    }

    func testKeepMineSavesMineOnTopOfTheirs() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        s.saveElsewhere(scene("theirs"))
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        await m.keepMine()
        XCTAssertEqual(s.saves.last?.base, 4, "against the server's current version")
        XCTAssertEqual(s.stored.scene, scene("mine"))
        XCTAssertEqual(s.stored.version, 5)
        XCTAssertEqual(m.status, .saved)
        XCTAssertEqual(m.version, 5)
    }

    func testKeepMineAgainstAnotherNewerVersionIsAConflictAgain() async {
        let s = FakeCanvasService(version: 3)
        let m = make(s)
        await m.load()
        s.saveElsewhere(scene("theirs"))
        m.handle(.save(baseVersion: 3, scene: scene("mine")))
        await settle()
        s.saveElsewhere(scene("theirs again"))
        await m.keepMine()
        XCTAssertEqual(m.status, .conflict(currentVersion: 5))
    }

    // MARK: Other failures

    func testAFailedSaveKeepsTheSceneAndRetries() async {
        let s = FakeCanvasService(version: 1)
        s.failNext = URLError(.notConnectedToInternet)
        let m = make(s)
        await m.load()
        m.handle(.save(baseVersion: 1, scene: scene("a")))
        await settle()
        guard case .saveFailed = m.status else { return XCTFail("\(m.status)") }
        XCTAssertEqual(m.unsaved, scene("a"))
        m.retrySave()
        await settle()
        XCTAssertEqual(m.status, .saved)
        XCTAssertNil(m.unsaved)
    }

    func testSelectionAndErrorMessages() {
        let m = make(FakeCanvasService())
        m.handle(.selection(count: 3, ids: ["a"]))
        XCTAssertEqual(m.selectionCount, 3)
        m.handle(.error("bad"))
        XCTAssertEqual(m.pageError, "bad")
    }

    func testCopyPutsSVGAndPNGOnThePasteboard() {
        let pb = NSPasteboard(name: NSPasteboard.Name("canvas-test-\(UUID().uuidString)"))
        CanvasViewerModel.copyToPasteboard(svg: "<svg/>", png: Data([1, 2]), pasteboard: pb)
        XCTAssertEqual(pb.string(forType: .string), "<svg/>")
        XCTAssertEqual(pb.data(forType: .png), Data([1, 2]))
        XCTAssertEqual(pb.data(forType: CanvasViewerModel.svgType), Data("<svg/>".utf8))
        pb.releaseGlobally()
    }

    // MARK: Closing the viewer, the list

    func testNoWebViewExistsUntilACanvasIsOpened() {
        let store = AppStore(demo: true)
        XCTAssertNil(store.viewingCanvas)
        XCTAssertFalse(store.readerOpen)
        store.openCanvas(CanvasSummary(id: "cnv-0123456789ab", workspaceId: "w1", name: "Home", version: 1, nodeCount: 0, bytes: 1, createdAt: 1, updatedAt: 2))
        XCTAssertEqual(store.viewingCanvas?.id, "cnv-0123456789ab")
        XCTAssertTrue(store.readerOpen, "the page under it is blocked like under the PR viewer")
    }

    func testTheListFollowsASavedVersionNewestFirst() {
        let store = AppStore(demo: true)
        let a = CanvasSummary(id: "cnv-aaaaaaaaaaaa", workspaceId: "w1", name: "A", version: 1, nodeCount: 0, bytes: 1, createdAt: 1, updatedAt: 10)
        let b = CanvasSummary(id: "cnv-bbbbbbbbbbbb", workspaceId: "w1", name: "B", version: 1, nodeCount: 0, bytes: 1, createdAt: 1, updatedAt: 20)
        store.canvases["w1"] = [b, a]
        store.noteCanvasSaved(DesignCanvas(id: a.id, workspaceId: "w1", name: "A", version: 2, nodeCount: 4, bytes: 9, createdAt: 1, updatedAt: 30, scene: CanvasScene(nodes: [])))
        XCTAssertEqual(store.canvases["w1"]?.map(\.id), [a.id, b.id])
        XCTAssertEqual(store.canvases["w1"]?.first?.version, 2)
        XCTAssertEqual(WorkspaceCanvasesSection.newName(existing: []), "Untitled canvas")
        XCTAssertEqual(WorkspaceCanvasesSection.newName(existing: [CanvasSummary(id: a.id, workspaceId: "w1", name: "Untitled canvas", version: 1, nodeCount: 0, bytes: 1, createdAt: 1, updatedAt: 1)]), "Untitled canvas 2")
        XCTAssertEqual(WorkspaceCanvasRow.subtitle(a), WorkspaceCanvasRow.subtitle(a))
    }
}
