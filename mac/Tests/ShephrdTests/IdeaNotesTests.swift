import XCTest
@testable import Shephrd

/// #96: note ideas on the wire (`stage: "note"`, `root: null`), an older server's idea with no `stage`, the quick-add
/// field's title/note split, and the `shephrd://idea/<id>` link.
final class IdeaNotesTests: XCTestCase {
    static let note = """
    {"id": "note-0a1b2c3d", "name": "Tide clock", "pitch": "A widget that shows the next high tide.", "root": null, "stage": "note",
     "items": [{"id": "prd", "label": "PRD", "status": "todo", "files": []}, {"id": "flows", "label": "User flows", "status": "todo", "files": []},
               {"id": "screens", "label": "Screens", "status": "todo", "files": []}, {"id": "brand", "label": "Logo & branding", "status": "todo", "files": []}],
     "done": 0, "agentPaneId": null, "brandChoice": null, "estimate": null, "graduatedTo": null,
     "createdAt": "2026-11-24T10:00:00.000Z", "updatedAt": "2026-11-24T10:00:00.000Z"}
    """

    func testDecodesANoteIdea() throws {
        let idea = try JSONDecoder().decode(Idea.self, from: Data(Self.note.utf8))
        XCTAssertNil(idea.root)
        XCTAssertEqual(idea.stage, .note)
        XCTAssertTrue(idea.isNote)
        XCTAssertEqual(idea.done, 0)
    }

    func testAnOlderServersIdeaIsActiveOrGraduated() throws {
        let idea = try JSONDecoder().decode(Idea.self, from: Data(IdeaDecodingTests.sample.utf8))
        XCTAssertNil(idea.stage)
        XCTAssertEqual(idea.stageOrDefault, .active)
        XCTAssertFalse(idea.isNote)
        var graduated = idea
        graduated.graduatedTo = IdeaGraduation(workspaceId: "w1", root: "/r", at: "2026-11-24T10:00:00.000Z")
        XCTAssertEqual(graduated.stageOrDefault, .graduated)
        let future = try JSONDecoder().decode(Idea.self, from: Data(Self.note.replacingOccurrences(of: "\"note\",\n", with: "\"someday\",\n").utf8))
        XCTAssertEqual(future.stage, .unknown)
        XCTAssertEqual(future.stageOrDefault, .active, "a stage this build doesn't know reads as active")
    }

    func testQuickAddSplitsTitleAndNote() {
        XCTAssertNil(IdeaQuickAdd.request("   \n  "))
        XCTAssertEqual(IdeaQuickAdd.request("  Tide clock  "), IdeaNoteRequest(title: "Tide clock", note: nil))
        XCTAssertEqual(IdeaQuickAdd.request("Tide clock\nnext high tide\nin a widget"), IdeaNoteRequest(title: "Tide clock", note: "next high tide\nin a widget"))
        XCTAssertEqual(IdeaQuickAdd.request(String(repeating: "x", count: 200))?.title?.count, NewIdeaForm.maxName)
    }

    func testIdeaLink() {
        XCTAssertEqual(Links.idea("note-0a1b2c3d").absoluteString, "shephrd://idea/note-0a1b2c3d")
    }
}
