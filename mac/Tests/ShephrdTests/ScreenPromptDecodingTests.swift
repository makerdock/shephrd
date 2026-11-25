import XCTest
@testable import Shephrd

/// Screen prompts on the wire (`ScreenPrompt` in packages/shared): a stuck idea agent's card as the server sent it in the
/// live check (an isolated herdr session, Claude Code 2.1.331 on a Bash permission menu), an idea that "Needs you", and
/// the answer's body. `Wire.swift`, `Ideas.swift` and `ScreenPrompt.swift` are shared with the iPhone app.
@MainActor
final class ScreenPromptDecodingTests: XCTestCase {
    static let card = """
    {"id": "stuck:tide-clock-qa:sp_4596aeb4a147", "workspaceId": "ideas", "ideaId": "tide-clock-qa", "kind": "blocked",
     "title": "Delete the scratch-cache directory? · Tide clock QA", "summary": "rm -rf ./scratch-cache", "at": 1795561964394,
     "orchestratorId": null, "paneId": "w2:p2", "requestId": null, "pr": null,
     "options": [{"key": "1", "label": "Yes", "description": null}, {"key": "4", "label": "No", "description": null}],
     "actions": ["answer"],
     "screenPrompt": {"id": "sp_4596aeb4a147", "paneId": "w2:p2", "kind": "menu", "question": "Delete the scratch-cache directory?",
       "detail": "rm -rf ./scratch-cache",
       "options": [{"key": "1", "label": "Yes", "description": null}, {"key": "2", "label": "Yes, and always allow access", "description": null},
                   {"key": "3", "label": "Yes, and switch to auto mode", "description": null}, {"key": "4", "label": "No", "description": null}],
       "freeText": false, "destructive": true, "reason": "Deletes files", "screen": "Do you want to proceed?\\n❯ 1. Yes",
       "agent": "Planning agent · Tide clock QA", "at": 1795561964394}}
    """

    func testStuckIdeaCardDecodes() throws {
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(Self.card.utf8))
        let sp = try XCTUnwrap(item.screenPrompt)
        XCTAssertEqual(sp.kind, .menu)
        XCTAssertEqual(sp.question, "Delete the scratch-cache directory?")
        XCTAssertEqual(sp.options.map(\.label).last, "No")
        XCTAssertTrue(sp.destructive)
        XCTAssertEqual(sp.reason, "Deletes files")
        XCTAssertEqual(sp.agent, "Planning agent · Tide clock QA")
        XCTAssertTrue(item.isIdeaCard)
        XCTAssertEqual(item.cardIdeaId, "tide-clock-qa")
        XCTAssertNil(item.prompt)
    }

    func testUnknownKindAndOlderServer() throws {
        let unknown = #"{"id": "sp_1", "paneId": "p", "kind": "something-new", "question": null, "detail": null, "options": [], "freeText": true, "destructive": false, "reason": null, "screen": "Type the code:", "agent": null, "at": 1}"#
        XCTAssertEqual(try JSONDecoder().decode(ScreenPrompt.self, from: Data(unknown.utf8)).kind, .unknown)
        // A card from a server without screen prompts decodes with none.
        let old = Self.card.replacingOccurrences(of: "\"screenPrompt\"", with: "\"ignored\"")
        XCTAssertNil(try JSONDecoder().decode(AttentionItem.self, from: Data(old.utf8)).screenPrompt)
    }

    func testAnswerEncodesOnlyWhatItIs() throws {
        XCTAssertEqual(String(data: try JSONEncoder().encode(ScreenPromptAnswer(option: 3)), encoding: .utf8), #"{"option":3}"#)
        XCTAssertEqual(String(data: try JSONEncoder().encode(ScreenPromptAnswer(text: "482913")), encoding: .utf8), #"{"text":"482913"}"#)
        let out = try JSONDecoder().decode(ScreenPromptAnswerResult.self, from: Data(#"{"ok":true,"keys":["down","down","down","enter"],"movedOn":true,"prompt":null}"#.utf8))
        XCTAssertTrue(out.movedOn)
        XCTAssertEqual(out.keys.count, 4)
    }

    func testAnIdeaWithAStuckAgentNeedsYouNotWorking() throws {
        var idea = try JSONDecoder().decode(Idea.self, from: Data(IdeaDecodingTests.sample.utf8))
        XCTAssertNil(idea.needsYou)
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(Self.card.utf8))
        idea.needsYou = item.screenPrompt
        idea.items[1].needsYou = true
        // Even over a review waiting: an agent stuck on its terminal is the first thing to clear.
        XCTAssertEqual(IdeaProgressSummary.rowState(idea), .needsYou)
        XCTAssertEqual(IdeaProgressSummary.RowState.needsYou.label, "Needs you")
    }
}
