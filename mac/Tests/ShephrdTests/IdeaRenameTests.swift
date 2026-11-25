import XCTest
@testable import Shephrd

/// Renaming an idea: `POST /ideas/:id/rename` and `/suggest-name` on the wire, and the Rename sheet's rules.
@MainActor
final class IdeaRenameTests: XCTestCase {
    func testDecodesARenameResult() throws {
        let json = """
        {"idea": \(IdeaNotesTests.note), "previousName": "a iphone game that leverages accelerometer", "tabsRenamed": 2, "tabError": null}
        """
        let r = try JSONDecoder().decode(RenameIdeaResult.self, from: Data(json.utf8))
        XCTAssertEqual(r.previousName, "a iphone game that leverages accelerometer")
        XCTAssertEqual(r.tabsRenamed, 2)
        XCTAssertNil(r.tabError)
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(RenameIdeaRequest(name: "Tilt Maze"))) as? [String: String]
        XCTAssertEqual(body, ["name": "Tilt Maze"])
    }

    func testSuggestionSaysWhereItCameFrom() throws {
        let ai = try JSONDecoder().decode(IdeaNameSuggestion.self, from: Data(#"{"name": "Tilt Maze", "source": "ai"}"#.utf8))
        XCTAssertTrue(ai.isAI)
        XCTAssertTrue(ai.caption.hasPrefix("Suggested by AI"))
        let fallback = try JSONDecoder().decode(IdeaNameSuggestion.self, from: Data(#"{"name": "Iphone game", "source": "heuristic"}"#.utf8))
        XCTAssertFalse(fallback.isAI)
        XCTAssertTrue(fallback.caption.contains("isn't available"))
        // A source this build doesn't know still decodes, and reads as not AI.
        XCTAssertFalse(try JSONDecoder().decode(IdeaNameSuggestion.self, from: Data(#"{"name": "X", "source": "cache"}"#.utf8)).isAI)
    }

    func testFormRules() {
        XCTAssertEqual(IdeaRenameForm.cleaned("  Tilt \n  Maze "), "Tilt Maze")
        XCTAssertEqual(IdeaRenameForm.problem("   ", current: "Old"), "Type a name.")
        XCTAssertEqual(IdeaRenameForm.problem(String(repeating: "x", count: 121), current: "Old"), "The name is over 120 characters.")
        XCTAssertNotNil(IdeaRenameForm.problem("a\u{0}b", current: "Old"))
        XCTAssertEqual(IdeaRenameForm.problem(" Old ", current: "Old"), "", "unchanged: Rename is off, with nothing to say")
        XCTAssertNil(IdeaRenameForm.problem("Tilt Maze", current: "Old"))
        XCTAssertNil(IdeaRenameForm.problem("Mazes/Marbles", current: "Old"), "the folder never moves, so a / is fine")
        XCTAssertTrue(IdeaRenameForm.footnote(id: "a-game", isNote: false).contains("The folder stays a-game"))
    }

    func testDemoRenameAndSuggest() async throws {
        let store = AppStore(demo: true)
        IdeaFixtures.load(into: store)
        let idea = try XCTUnwrap(store.ideas.first)
        if case .failure = await store.renameIdea(idea, to: "  Tilt   Maze ") { XCTFail("demo rename failed") }
        XCTAssertEqual(store.ideas.first { $0.id == idea.id }?.name, "Tilt Maze")
        guard case .success(let s) = await store.suggestIdeaName(idea) else { return XCTFail("demo suggest failed") }
        XCTAssertTrue(s.isAI)
    }
}
