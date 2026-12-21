import XCTest
@testable import Shephrd

/// The Figma mirrors in `FigmaWire.swift` (packages/shared/src/figma.ts): decode what the server sends, tolerate what it may add.
final class FigmaWireTests: XCTestCase {
    static let fileJSON = """
    {"key":"AbC123","workspaceId":"w1","name":"Design system","owner":"ana","editorType":"figma","version":"9001","lastModified":1700000000000,
     "pages":[{"id":"0:1","name":"Cover","canvasId":"cnv-0123456789ab","nodeCount":120,"truncated":false,"importedVersion":"9001","contentHash":"abc"},
              {"id":"0:2","name":"Old","canvasId":null,"nodeCount":null,"truncated":false,"importedVersion":null,"removed":true}],
     "components":[{"id":"1:2","name":"Button","description":null}],"linkedAt":1,"fetchedAt":2,"lastOpenedAt":3}
    """

    func testDecodesAFileWithPagesAndComponents() throws {
        let f = try JSONDecoder().decode(FigmaFile.self, from: Data(Self.fileJSON.utf8))
        XCTAssertEqual(f.id, "AbC123")
        XCTAssertEqual(f.pages.map(\.isImported), [true, false])
        XCTAssertEqual(f.livePages.map(\.id), ["0:1"], "a page Figma dropped is not live")
        XCTAssertEqual(f.components.first?.description, nil)
        XCTAssertEqual(f.lastModifiedDate, Date(timeIntervalSince1970: 1_700_000_000))
    }

    func testStatusStatesAndTheRateLimit() throws {
        let json = #"{"configured":true,"hint":"a1b2","state":"limited","user":{"handle":"ana","email":null},"rate":{"planTier":"starter","limitType":"low","limitedUntil":4102444800000,"observedAt":1},"lastError":null,"checkedAt":5}"#
        let s = try JSONDecoder().decode(FigmaStatus.self, from: Data(json.utf8))
        XCTAssertEqual(s.state, .limited)
        XCTAssertEqual(s.limitedUntil, Date(timeIntervalSince1970: 4_102_444_800))
        let future = try JSONDecoder().decode(FigmaStatus.self, from: Data(#"{"configured":true,"hint":null,"state":"quarantined","user":null,"rate":null,"lastError":null,"checkedAt":null}"#.utf8))
        XCTAssertEqual(future.state, .other, "a state the app does not know does not fail the decode")
    }

    func testUpdateResultAndUnknownValues() throws {
        let json = """
        {"status":"limited","retryAfterSec":120,"checkedAt":7,"file":\(Self.fileJSON),
         "pages":[{"id":"0:1","name":"Cover","result":"updated","canvasId":"cnv-0123456789ab","nodeCount":3},{"id":"0:3","name":"X","result":"skipped","canvasId":null},{"id":"0:4","name":"Y","result":"teleported","canvasId":null}]}
        """
        let r = try JSONDecoder().decode(UpdateFigmaFileResult.self, from: Data(json.utf8))
        XCTAssertEqual(r.status, .limited)
        XCTAssertEqual(r.retryAfterSec, 120)
        XCTAssertEqual(r.pages.map(\.result), [.updated, .skipped, .other])
        XCTAssertEqual(try JSONDecoder().decode(UpdateFigmaFileResult.Status.self, from: Data(#""up-to-date""#.utf8)), .upToDate)
    }

    func testImportResultCarriesTheCanvasWithItsSource() throws {
        let json = """
        {"file":\(Self.fileJSON),"canvas":{"id":"cnv-0123456789ab","workspaceId":"w1","name":"Cover","version":2,"nodeCount":120,"bytes":9,"createdAt":1,"updatedAt":2,
         "source":{"kind":"figma","fileKey":"AbC123","pageId":"0:1","fileVersion":"9001"}},
         "stats":{"nodes":120,"images":2,"rasterized":1,"unknownTypes":["STAR"],"approximated":3},"warnings":["one image skipped"],"truncated":false}
        """
        let r = try JSONDecoder().decode(ImportFigmaPageResult.self, from: Data(json.utf8))
        XCTAssertEqual(r.canvas.source?.isFigma, true)
        XCTAssertEqual(r.canvas.source?.pageId, "0:1")
        XCTAssertEqual(r.stats.unknownTypes, ["STAR"])
    }

    func testAPlainCanvasHasNoSource() throws {
        let c = try JSONDecoder().decode(CanvasSummary.self, from: Data(#"{"id":"cnv-0123456789ab","workspaceId":"w1","name":"A","version":1,"nodeCount":0,"bytes":1,"createdAt":1,"updatedAt":1}"#.utf8))
        XCTAssertNil(c.source)
    }
}
