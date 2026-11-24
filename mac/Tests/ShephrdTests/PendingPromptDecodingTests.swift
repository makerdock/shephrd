import XCTest
@testable import Shephrd

/// Hook-held prompts on the wire (`PendingPrompt` in packages/shared): a permission card decodes with its effects, a
/// question with every question, and a malformed prompt never drops the Orchestrator it rides on. `Wire.swift` is
/// shared with the iPhone app, so this covers both.
final class PendingPromptDecodingTests: XCTestCase {
    func testPermissionCardDecodes() throws {
        let json = """
        {"id": "prompt:p1", "workspaceId": "w1", "kind": "blocked", "title": "S: Run a command?", "summary": "s", "at": 1,
         "orchestratorId": "t1", "paneId": "wH:p1", "requestId": null, "pr": null, "actions": ["answer", "open"],
         "options": [{"key": "1", "label": "Yes", "description": null}],
         "prompt": {"id": "p1", "paneId": "wH:p1", "kind": "permission", "title": "Run a command?", "body": "Create a file",
                    "options": [{"n": 1, "label": "Yes", "description": null, "effect": "allow"},
                                {"n": 2, "label": "Yes, and don't ask again", "description": "x", "effect": "allow-always"},
                                {"n": 3, "label": "No", "description": null, "effect": "deny"}],
                    "multiSelect": false, "questions": [], "tool": "Bash", "command": "touch a.txt", "alwaysRule": "Bash(touch *)",
                    "freeText": true, "createdAt": 1, "expiresAt": 2}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        let p = try XCTUnwrap(item.prompt)
        XCTAssertEqual(p.kind, .permission)
        XCTAssertEqual(p.options.map(\.effect), [.allow, .allowAlways, .deny])
        XCTAssertEqual(p.command, "touch a.txt")
        XCTAssertEqual(p.questions.count, 1, "a permission is one question")
    }

    func testQuestionsAndLenientDecoding() throws {
        let json = """
        {"id": "p2", "paneId": "wH:p2", "kind": "question", "title": "cua install", "body": "How?",
         "options": [{"n": 1, "label": "Script", "description": "curl"}], "multiSelect": false,
         "questions": [{"header": "cua install", "question": "How?", "options": [{"n": 1, "label": "Script"}], "multiSelect": false},
                       {"header": null, "question": "Checks?", "options": [{"n": 1, "label": "Lint"}, {"n": 2, "label": "Tests"}], "multiSelect": true}],
         "tool": null, "command": null, "alwaysRule": null, "freeText": true, "createdAt": 1, "expiresAt": 2}
        """
        let p = try JSONDecoder().decode(PendingPrompt.self, from: Data(json.utf8))
        XCTAssertEqual(p.questions.map(\.multiSelect), [false, true])
        let odd = try JSONDecoder().decode(PendingPrompt.self, from: Data(#"{"id": "p3", "paneId": "x", "kind": "later"}"#.utf8))
        XCTAssertEqual(odd.kind, .unknown)
        XCTAssertTrue(odd.options.isEmpty)
    }

    func testAnswerEncodesOnlyWhatIsSet() throws {
        let data = try JSONEncoder().encode(PendingPromptAnswer(answers: [.init(choices: [2])]))
        XCTAssertEqual(String(decoding: data, as: UTF8.self), #"{"answers":[{"choices":[2]}]}"#)
    }
}
