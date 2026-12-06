import XCTest
@testable import Shephrd

/// `request_secret` cards on the wire (`SecretRequest` in packages/shared): the card decodes with its request, and the
/// answer encodes as `{value}` or `{cancel: true}` only. `Wire.swift` is shared with the iPhone app, so this covers both.
final class SecretRequestDecodingTests: XCTestCase {
    func testSecretCardDecodes() throws {
        let json = """
        {"id": "secret:s1", "workspaceId": "w1", "kind": "blocked", "title": "Payments needs OPENAI_API_KEY",
         "summary": "To call the API. Saved to /Users/u/wt/.env.", "at": 1, "orchestratorId": "w1:t2", "paneId": "w1:p2",
         "requestId": null, "pr": null, "options": [], "actions": [],
         "secret": {"id": "s1", "name": "OPENAI_API_KEY", "why": "To call the API.", "target": "/Users/u/wt/.env",
                    "replaces": true, "who": "Payments", "paneId": "w1:p2", "orchestratorId": "w1:t2", "workspaceId": "w1",
                    "createdAt": 1, "expiresAt": 2, "kind": "text", "accept": [], "maxBytes": 1048576, "envTarget": null}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        let s = try XCTUnwrap(item.secret)
        XCTAssertEqual(s.name, "OPENAI_API_KEY")
        XCTAssertEqual(s.who, "Payments")
        XCTAssertTrue(s.replaces)
        XCTAssertNil(item.prompt)
        XCTAssertFalse(s.isFile)
    }

    func testFileRequestDecodesAndChecksFiles() throws {
        let json = """
        {"id": "s2", "name": "APNS_AUTH_KEY", "why": "Push.", "target": "/d/secrets/APNS_AUTH_KEY.p8", "replaces": false,
         "who": "Push", "paneId": null, "orchestratorId": null, "workspaceId": "w1", "createdAt": 1, "expiresAt": 2,
         "kind": "file", "accept": [".p8"], "maxBytes": 1048576, "envTarget": null}
        """
        let s = try JSONDecoder().decode(SecretRequest.self, from: Data(json.utf8))
        XCTAssertTrue(s.isFile)
        XCTAssertEqual(s.acceptLabel, ".p8")
        XCTAssertNil(s.problem(filename: "AuthKey_ABC.P8", size: 257))
        XCTAssertNotNil(s.problem(filename: "notes.txt", size: 10))
        XCTAssertNotNil(s.problem(filename: "k.p8", size: 0))
        XCTAssertTrue(try XCTUnwrap(s.problem(filename: "k.p8", size: 3 * 1_048_576)).contains("limit"))
    }

    func testAnswerEncodesOnlyWhatItIs() throws {
        let save = String(data: try JSONEncoder().encode(SecretAnswer(value: "v")), encoding: .utf8)
        XCTAssertEqual(save, #"{"value":"v"}"#)
        let cancel = String(data: try JSONEncoder().encode(SecretAnswer(cancel: true)), encoding: .utf8)
        XCTAssertEqual(cancel, #"{"cancel":true}"#)
    }

    func testDisplayTargetShortensHome() {
        let s = SecretRequest(id: "s", name: "A", why: "", target: NSHomeDirectory() + "/.shephrd/.env", who: "W",
                              workspaceId: "w", createdAt: 0, expiresAt: 0)
        XCTAssertEqual(s.displayTarget, "~/.shephrd/.env")
    }
}
