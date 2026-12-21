import XCTest
@testable import Shephrd

/// The `SheetExport` wire mirror (packages/shared/src/canvases.ts) and the toolbar model behind "Export for Sheet".
@MainActor
final class SheetExportTests: XCTestCase {
    private let json = """
    {"canvasId":"cnv-0123456789ab","version":3,"format":"html","fileName":"Home.html","bytes":120,
     "stats":{"frames":2,"groups":0,"rects":1,"text":3,"images":1,"vectors":0,"readOnly":2,"annotations":1,"missingImages":1},
     "warnings":["one-way export"],"html":"<!doctype html>"}
    """

    private func export() throws -> SheetExport { try JSONDecoder().decode(SheetExport.self, from: Data(json.utf8)) }

    private struct Fake: SheetExportService {
        var result: Result<SheetExport, Error>
        func sheetExport(workspaceId: String, id: String, version: Int?) async throws -> SheetExport { try result.get() }
    }

    private let ref = CanvasRef(workspaceId: "w1", id: "cnv-0123456789ab", name: "Home")

    func testDecodesTheExport() throws {
        let e = try export()
        XCTAssertEqual(e.version, 3)
        XCTAssertEqual(e.stats.readOnly, 2)
        XCTAssertEqual(e.stats.annotations, 1)
        XCTAssertEqual(e.warnings, ["one-way export"])
    }

    func testNoteNamesFigmaCopiesAndMissingImages() throws {
        XCTAssertEqual(SheetExportModel.note(try export()), "2 Figma nodes are copies · 1 image missing")
        var e = try export()
        e.stats.readOnly = 1; e.stats.missingImages = 0
        XCTAssertEqual(SheetExportModel.note(e), "1 Figma node is a copy")
        e.stats.readOnly = 0
        XCTAssertNil(SheetExportModel.note(e))
    }

    func testSaveReportsTheFileName() async throws {
        let m = SheetExportModel(ref: ref, service: Fake(result: .success(try export())))
        var saved: String?
        m.save = { saved = $0.html; return $0.fileName }
        await m.run(.saveFile)
        XCTAssertEqual(saved, "<!doctype html>")
        XCTAssertEqual(m.phase, .done(what: "Saved Home.html", note: "2 Figma nodes are copies · 1 image missing"))
    }

    func testCancellingTheSavePanelIsNotAnError() async throws {
        let m = SheetExportModel(ref: ref, service: Fake(result: .success(try export())))
        m.save = { _ in nil }
        await m.run(.saveFile)
        XCTAssertEqual(m.phase, .idle)
    }

    func testCopyPutsTheHTMLOnTheClipboardHook() async throws {
        let m = SheetExportModel(ref: ref, service: Fake(result: .success(try export())))
        var copied: String?
        m.copy = { copied = $0 }
        await m.run(.copyHTML)
        XCTAssertEqual(copied, "<!doctype html>")
        if case .done(let what, _) = m.phase { XCTAssertEqual(what, "Copied the HTML") } else { XCTFail("\(m.phase)") }
    }

    func testAServerErrorIsShownAndDismissable() async {
        let m = SheetExportModel(ref: ref, service: Fake(result: .failure(URLError(.notConnectedToInternet))))
        await m.run(.copyHTML)
        if case .failed = m.phase {} else { XCTFail("\(m.phase)") }
        m.dismiss()
        XCTAssertEqual(m.phase, .idle)
    }
}
