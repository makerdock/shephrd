import XCTest
@testable import Shephrd

@MainActor
private final class FakeFigma: FigmaService {
    var status = FigmaStatus(configured: true, hint: "a1b2", state: .ok, user: .init(handle: "ana", email: nil), rate: nil, lastError: nil, checkedAt: 1)
    var files: [FigmaFile] = []
    var linkResult: Result<FigmaFile, Error> = .failure(URLError(.badURL))
    var updateResult: Result<UpdateFigmaFileResult, Error> = .failure(URLError(.badURL))
    var importResult: Result<ImportFigmaPageResult, Error> = .failure(URLError(.badURL))
    var linked: [String] = []
    var updates = 0
    var imports: [String] = []
    var hold: CheckedContinuation<Void, Never>?
    var holdUpdate = false

    func figmaStatus(check: Bool) async throws -> FigmaStatus { status }
    func figmaFiles(workspaceId: String) async throws -> [FigmaFile] { files }
    func linkFigmaFile(workspaceId: String, url: String) async throws -> FigmaFile { linked.append(url); return try linkResult.get() }
    func figmaFile(workspaceId: String, key: String) async throws -> FigmaFile {
        guard let f = files.first(where: { $0.key == key }) else { throw URLError(.fileDoesNotExist) }
        return f
    }
    func updateFigmaFile(workspaceId: String, key: String) async throws -> UpdateFigmaFileResult {
        updates += 1
        if holdUpdate { await withCheckedContinuation { hold = $0 } }
        return try updateResult.get()
    }
    func importFigmaPage(workspaceId: String, key: String, pageId: String) async throws -> ImportFigmaPageResult { imports.append(pageId); return try importResult.get() }
}

@MainActor
final class FigmaDesignModelTests: XCTestCase {
    private func page(_ id: String, _ name: String, canvas: String? = nil, removed: Bool? = nil) -> FigmaPageRef {
        FigmaPageRef(id: id, name: name, canvasId: canvas, nodeCount: canvas == nil ? nil : 10, truncated: false, importedVersion: canvas == nil ? nil : "1", contentHash: nil, removed: removed)
    }
    private func file(_ key: String = "K1", name: String = "Design", pages: [FigmaPageRef]? = nil) -> FigmaFile {
        FigmaFile(key: key, workspaceId: "w1", name: name, owner: "ana", editorType: "figma", version: "1", lastModified: 1_700_000_000_000,
                  pages: pages ?? [page("0:1", "Cover", canvas: "cnv-0123456789ab"), page("0:2", "Flows"), page("0:3", "Gone", canvas: "cnv-0123456789ac", removed: true)],
                  components: [], linkedAt: 1, fetchedAt: 1, lastOpenedAt: 1)
    }
    private func model(_ s: FakeFigma, now: Date = Date(timeIntervalSince1970: 1_000)) -> FigmaDesignModel {
        FigmaDesignModel(workspaceId: "w1", service: s, now: { now })
    }
    private func settle() async { for _ in 0..<20 { await Task.yield() }; try? await Task.sleep(nanoseconds: 20_000_000) }
    private func result(_ status: UpdateFigmaFileResult.Status, pages: [FigmaPageUpdate] = [], retry: Int? = nil, file f: FigmaFile? = nil) -> UpdateFigmaFileResult {
        UpdateFigmaFileResult(status: status, file: f ?? file(), pages: pages, retryAfterSec: retry, checkedAt: 2_000_000)
    }

    func testLoadReadsStatusAndRecent() async {
        let s = FakeFigma(); s.files = [file("A"), file("B")]
        let m = model(s)
        await m.load()
        XCTAssertEqual(m.files.map(\.key), ["A", "B"]); XCTAssertTrue(m.loaded); XCTAssertEqual(m.status?.state, .ok)
    }

    func testOpeningAFileShowsItsFirstImportedPageAndMovesItToTheTopOfRecent() async {
        let s = FakeFigma(); s.files = [file("A"), file("B", pages: [page("1:1", "P", canvas: "cnv-0123456789ad")])]
        let m = model(s); await m.load()
        await m.open(key: "B")
        XCTAssertEqual(m.file?.key, "B"); XCTAssertEqual(m.tab, .page("1:1")); XCTAssertEqual(m.openPages, ["1:1"])
        XCTAssertEqual(m.files.first?.key, "B")
    }

    func testAFileWithNoPagesStaysOnTheFilesTab() async {
        let s = FakeFigma(); s.files = [file("A", pages: [])]
        let m = model(s); await m.load(); await m.open(key: "A")
        XCTAssertEqual(m.tab, .files); XCTAssertEqual(m.openPages, []); XCTAssertTrue(m.closedPages.isEmpty)
    }

    func testTabsOpenCloseAndThePlusMenuOffersOnlyLivePagesThatAreClosed() async {
        let s = FakeFigma(); s.files = [file("A")]
        s.importResult = .failure(URLError(.cannotConnectToHost))
        let m = model(s); await m.load(); await m.open(key: "A")
        XCTAssertEqual(m.openPages, ["0:1"])
        XCTAssertEqual(m.closedPages.map(\.id), ["0:2"], "a removed page is not offered")
        m.openPage("0:2"); await settle()
        XCTAssertEqual(m.tab, .page("0:2")); XCTAssertEqual(s.imports, ["0:2"], "a page that was never imported is imported when opened")
        m.closeTab("0:2")
        XCTAssertEqual(m.tab, .page("0:1")); m.closeTab("0:1")
        XCTAssertEqual(m.tab, .files); XCTAssertEqual(m.closedPages.map(\.id), ["0:1", "0:2"])
    }

    func testAFailedImportIsShownOnThePageAndRetriable() async {
        let s = FakeFigma(); s.files = [file("A", pages: [page("0:2", "Flows")])]
        s.importResult = .failure(APIClient.APIError.http(status: 502, body: #"{"error":"Figma could not render it"}"#))
        let m = model(s); await m.load(); await m.open(key: "A"); await settle()
        XCTAssertEqual(m.importErrors["0:2"], "Figma could not render it")
        s.importResult = .success(ImportFigmaPageResult(file: file("A", pages: [page("0:2", "Flows", canvas: "cnv-0123456789ae")]), canvas: CanvasSummary(id: "cnv-0123456789ae", workspaceId: "w1", name: "Flows", version: 1, nodeCount: 1, bytes: 1, createdAt: 1, updatedAt: 1),
                                                          stats: .init(nodes: 1, images: 0, rasterized: 0, unknownTypes: [], approximated: 0), warnings: [], truncated: false))
        await m.importPage("0:2")
        XCTAssertNil(m.importErrors["0:2"]); XCTAssertEqual(m.page("0:2")?.canvasId, "cnv-0123456789ae"); XCTAssertEqual(m.pageRevision["0:2"], 1)
    }

    func testLinkChecksThePasteBeforeAnyCall() async {
        let s = FakeFigma(); let m = model(s)
        for bad in ["hello", "http://www.figma.com/design/x", "https://evil.example/figma.com/design/x", "https://notfigma.com/x", String(repeating: "a", count: 3000)] {
            m.linkText = bad; await m.link()
            XCTAssertNotNil(m.linkError, bad.prefix(30).description); XCTAssertFalse(m.canLink)
        }
        XCTAssertEqual(s.linked, [], "a link that cannot be Figma's never reaches the server")
        XCTAssertNil(FigmaDesignModel.linkProblem("https://www.figma.com/design/AbC/Name?node-id=1-2"))
        XCTAssertNil(FigmaDesignModel.linkProblem("  https://figma.com/file/AbC  "), "pasted whitespace is trimmed")
    }

    func testLinkingOpensTheFileAndClearsTheField() async {
        let s = FakeFigma(); s.linkResult = .success(file("N"))
        let m = model(s); await m.load()
        m.linkText = " https://www.figma.com/design/N/x "
        XCTAssertTrue(m.canLink)
        await m.link()
        XCTAssertEqual(s.linked, ["https://www.figma.com/design/N/x"]); XCTAssertEqual(m.linkText, ""); XCTAssertEqual(m.file?.key, "N"); XCTAssertEqual(m.files.first?.key, "N")
    }

    func testALinkTheServerRefusesShowsItsReasonAndARateLimitShowsTheWait() async {
        let s = FakeFigma(); let m = model(s)
        s.linkResult = .failure(APIClient.APIError.http(status: 400, body: #"{"error":"not a Figma design link"}"#))
        m.linkText = "https://www.figma.com/community/x"; await m.link()
        XCTAssertEqual(m.linkError, "Not a Figma design link")
        s.linkResult = .failure(FigmaRateLimited(retryAfterSec: 125))
        await m.link()
        XCTAssertEqual(m.linkError, "Figma is rate limiting this server. Try again in 2 min.")
        XCTAssertNotNil(m.limitedUntil)
    }

    func testNoTokenBlocksLinkingAndUpdate() async {
        let s = FakeFigma(); s.status.state = .unconfigured; s.status.configured = false; s.files = [file("A")]
        let m = model(s); await m.load(); await m.open(key: "A")
        XCTAssertTrue(m.needsToken); XCTAssertFalse(m.canUpdate)
        m.linkText = "https://www.figma.com/design/N/x"; XCTAssertFalse(m.canLink)
        XCTAssertEqual(m.updateLabel(at: Date()).detail, "Add a Figma token in Settings first.")
        s.status.state = .invalid
        await m.recheckStatus(); XCTAssertTrue(m.needsToken)
        s.status.state = .ok
        await m.recheckStatus(); XCTAssertFalse(m.needsToken); XCTAssertTrue(m.canUpdate)
    }

    func testUpdateUpToDateThenUpdatedBumpsOnlyTheChangedPages() async {
        let s = FakeFigma(); s.files = [file("A")]
        let m = model(s); await m.load(); await m.open(key: "A")
        s.updateResult = .success(result(.upToDate))
        await m.updateFile()
        XCTAssertEqual(m.update, .upToDate(Date(timeIntervalSince1970: 2_000))); XCTAssertEqual(m.updateLabel(at: Date()).title, "Up to date")
        s.updateResult = .success(result(.updated, pages: [FigmaPageUpdate(id: "0:1", name: "Cover", result: .updated, canvasId: "cnv-0123456789ab", nodeCount: 11, error: nil),
                                                           FigmaPageUpdate(id: "0:2", name: "Flows", result: .new, canvasId: nil, nodeCount: nil, error: nil)]))
        await m.updateFile()
        XCTAssertEqual(m.update, .updated(pages: 1, Date(timeIntervalSince1970: 2_000))); XCTAssertEqual(m.pageRevision["0:1"], 1); XCTAssertNil(m.pageRevision["0:2"])
        XCTAssertEqual(m.updateLabel(at: Date()).title, "Updated 1 page")
    }

    func testARateLimitedUpdateCountsDownAndIsNotRetriedUntilItEnds() async {
        let s = FakeFigma(); s.files = [file("A")]
        var clock = Date(timeIntervalSince1970: 1_000)
        let m = FigmaDesignModel(workspaceId: "w1", service: s, now: { clock })
        await m.load(); await m.open(key: "A")
        s.updateResult = .failure(FigmaRateLimited(retryAfterSec: 300))
        await m.updateFile()
        XCTAssertEqual(m.update, .limited(until: Date(timeIntervalSince1970: 1_300)))
        XCTAssertFalse(m.canUpdate); XCTAssertEqual(s.updates, 1)
        XCTAssertEqual(m.updateLabel(at: clock).title, "Update in 5 min")
        await m.updateFile(); XCTAssertEqual(s.updates, 1, "pressing during the wait calls nothing")
        clock = Date(timeIntervalSince1970: 1_301)
        XCTAssertTrue(m.canUpdate, "the button comes back when the wait is over")
    }

    func testAPartialUpdateKeepsTheWorkAndSaysTheNextOneContinues() async {
        let s = FakeFigma(); s.files = [file("A")]
        var clock = Date(timeIntervalSince1970: 1_000)
        let m = FigmaDesignModel(workspaceId: "w1", service: s, now: { clock })
        await m.load(); await m.open(key: "A")
        s.updateResult = .success(result(.limited, pages: [FigmaPageUpdate(id: "0:1", name: "Cover", result: .updated, canvasId: "cnv-0123456789ab", nodeCount: 1, error: nil),
                                                           FigmaPageUpdate(id: "0:2", name: "Flows", result: .skipped, canvasId: nil, nodeCount: nil, error: nil)], retry: 90))
        await m.updateFile()
        XCTAssertEqual(m.update, .partial(done: 1, until: Date(timeIntervalSince1970: 1_090)))
        XCTAssertEqual(m.pageRevision["0:1"], 1, "what was updated is shown")
        XCTAssertEqual(m.updateLabel(at: Date(timeIntervalSince1970: 1_000)).title, "Update in 2 min", "during Figma's wait the button counts down")
        clock = Date(timeIntervalSince1970: 1_100)
        XCTAssertEqual(m.updateLabel(at: clock).title, "Partly updated")
        XCTAssertTrue(m.updateLabel(at: clock).detail?.contains("continues") == true)
        XCTAssertTrue(m.canUpdate)
    }

    func testAFailedUpdateIsShownAndRetriableAndOnlyOneRunsAtATime() async {
        let s = FakeFigma(); s.files = [file("A")]
        let m = model(s); await m.load(); await m.open(key: "A")
        s.updateResult = .failure(APIClient.APIError.http(status: 409, body: #"{"error":"an update is already running"}"#))
        await m.updateFile()
        XCTAssertEqual(m.update, .failed("An update is already running")); XCTAssertTrue(m.canUpdate)
        s.holdUpdate = true; s.updateResult = .success(result(.upToDate))
        let t = Task { await m.updateFile() }
        await settle()
        XCTAssertEqual(m.update, .checking); XCTAssertFalse(m.canUpdate)
        await m.updateFile(); XCTAssertEqual(s.updates, 2, "a second press while checking does nothing")
        s.hold?.resume(); await t.value
        XCTAssertEqual(m.update, .upToDate(Date(timeIntervalSince1970: 2_000)))
    }

    func testAPageFigmaDroppedClosesItsTab() async {
        let s = FakeFigma(); s.files = [file("A")]
        let m = model(s); await m.load(); await m.open(key: "A")
        XCTAssertEqual(m.tab, .page("0:1"))
        s.updateResult = .success(result(.updated, file: file("A", pages: [page("0:2", "Flows")])))
        await m.updateFile()
        XCTAssertEqual(m.openPages, []); XCTAssertEqual(m.tab, .files)
    }

    func testWaitsAreSaidInPlainUnits() {
        XCTAssertEqual(FigmaDesignModel.duration(1), "1 s"); XCTAssertEqual(FigmaDesignModel.duration(45), "45 s"); XCTAssertEqual(FigmaDesignModel.duration(59), "59 s"); XCTAssertEqual(FigmaDesignModel.duration(60), "1 min"); XCTAssertEqual(FigmaDesignModel.duration(120), "2 min")
        XCTAssertEqual(FigmaDesignModel.duration(3600), "1 h"); XCTAssertEqual(FigmaDesignModel.duration(3900), "1 h 5 min")
    }

    func testTheConnectionChipForEveryState() {
        func state(_ s: FigmaState, user: Bool = false) -> FigmaStatus { FigmaStatus(configured: s != .unconfigured, hint: nil, state: s, user: user ? .init(handle: "ana", email: nil) : nil, rate: nil, lastError: nil, checkedAt: nil) }
        XCTAssertEqual(FigmaDesignView.connection(state(.ok, user: true)).text, "Connected · ana")
        XCTAssertEqual(FigmaDesignView.connection(state(.ok)).text, "Connected")
        XCTAssertEqual(FigmaDesignView.connection(state(.unconfigured)).text, "Not connected")
        XCTAssertEqual(FigmaDesignView.connection(state(.invalid)).text, "Token refused")
        XCTAssertEqual(FigmaDesignView.connection(state(.limited)).text, "Rate limited")
        XCTAssertEqual(FigmaDesignView.connection(nil).text, "Figma")
    }

    func testCardSubtitleLeavesOutWhatIsMissing() {
        var f = file(); XCTAssertTrue(FigmaFileCard.subtitle(f, now: Date(timeIntervalSince1970: 1_700_086_400)).hasPrefix("2 pages · ana · "))
        f.owner = nil; f.lastModified = nil; f.pages = []
        XCTAssertEqual(FigmaFileCard.subtitle(f), "0 pages")
    }
}
