import XCTest
@testable import Shephrd

/// The PR viewer's wire types (`packages/shared/src/pull-requests.ts`) decode what the server sends. The fixture is the
/// server's own mapping of a real PR (makerdock/shephrd#508, trimmed), read with `github/pr-detail.ts`.
final class PullRequestDetailWireTests: XCTestCase {
    func testDecodesTheServersDetail() throws {
        let json = #"""
{"repo": "makerdock/shephrd", "number": 508, "url": "https://github.com/makerdock/shephrd/pull/508", "title": "feat: credits and quota status with usage charts", "body": "## What\n- Server `server/src/credits/`: ", "state": "open", "draft": false, "author": "octo", "authorAvatarUrl": null, "baseRef": "main", "headRef": "feat/credits-quota-status-charts-a74b", "headSha": "fdf6387e365a4c462b861691f179fa202cca2f80", "crossRepository": false, "mergeable": true, "mergeStateStatus": "CLEAN", "reviewDecision": null, "additions": 1148, "deletions": 0, "changedFiles": 27, "createdAt": 1797347228000, "updatedAt": 1797347594000, "mergedAt": null, "closedAt": null, "checksState": null, "checks": [], "files": [{"path": "docs/API.md", "previousPath": null, "status": "modified", "additions": 6, "deletions": 0, "patch": "@@ -167,6 +167,12 @@ request whose handler is gone answers 409. The box gets `{saved: true, name, pat\n `{cancelled: true, name, reason?}`. The plugin waits up to 18 minutes for this tool (the server's 15 plus grace), and the\n bridge keeps the box on the 1 s poll and holds its lease while the handler runs.", "binary": false, "tooLarge": false}, {"path": "docs/overview/STRUCTURE_MAC.md", "previousPath": null, "status": "modified", "additions": 1, "deletions": 0, "patch": "@@ -53,6 +53,7 @@ voice mode: alignment.current \u2500\u2500\u25b6 VoiceController: AVSpeechSynthesizer spe\n |---|---|\n | `Package.swift` | SwiftPM manifest: one executable target, macOS 14, Swift 5 language mode. |", "binary": false, "tooLarge": false}], "threads": [{"id": "PRRT_kwDOV5SaYs7Ed-NH", "path": "mac/Sources/Shephrd/Views/Shell/CreditsStatus.swift", "line": 37, "startLine": 37, "originalLine": 37, "side": "RIGHT", "isResolved": false, "isOutdated": false, "diffHunk": "@@ -0,0 +1,147 @@\n+import Charts", "resolvedBy": null, "viewerCanResolve": true, "viewerCanUnresolve": false, "viewerCanReply": true, "comments": [{"id": "PRRC_kwDOV5SaYs8AAAABJfOmZA", "databaseId": 4931692132, "author": "chatgpt-codex-connector", "avatarUrl": null, "body": "**<sub><sub>![P2 Badge](https:", "createdAt": 1797347590000, "url": "https://github.com/makerdock/shephrd/pull/508#discussion_r4931692132"}], "commentsTruncated": false}], "reviews": [{"id": "PRR_kwDOV5SaYs8AAAABero2iA", "databaseId": 6353991304, "author": "chatgpt-codex-connector", "avatarUrl": null, "state": "COMMENTED", "body": "<!-- codex-review-receipt:v1 -", "submittedAt": 1797347590000, "url": "https://github.com/makerdock/shephrd/pull/508#pullrequestreview-6353991304"}], "comments": [{"id": "IC_kwDOV5SaYs8AAAABzU8AfA", "databaseId": 7739474044, "author": "chatgpt-codex-connector", "avatarUrl": null, "body": "<!-- codex-pull-request-review", "createdAt": 1797347239000, "url": "https://github.com/makerdock/shephrd/pull/508#issuecomment-7739474044"}], "session": {"orchestratorId": "wA:t1", "name": "Credits", "requestId": null, "live": true, "closedId": null}, "truncated": {"files": false, "threads": false, "reviews": false, "comments": false, "checks": false}, "viewer": "octo", "viewerCanMerge": true, "readAt": 1797348059904}
"""#
        let d = try JSONDecoder().decode(PullRequestDetail.self, from: Data(json.utf8))
        XCTAssertEqual(d.number, 508)
        XCTAssertEqual(d.state, "open")
        XCTAssertEqual(d.files.count, 2)
        XCTAssertEqual(d.threads.first?.side, "RIGHT")
        XCTAssertNotNil(d.threads.first?.comments.first?.databaseId)
        XCTAssertEqual(d.session?.orchestratorId, "wA:t1")
        XCTAssertEqual(d.truncated.files, false)
    }

    func testDecodesAWriteResult() throws {
        let json = #"{"posted":{"id":"IC_1","databaseId":3,"author":"me","avatarUrl":null,"body":"Hi","createdAt":1,"url":null},"delivered":{"to":"session","orchestratorId":"t1","reopened":true,"error":null}}"#
        let r = try JSONDecoder().decode(PrWriteResult<PrIssueComment>.self, from: Data(json.utf8))
        XCTAssertEqual(r.posted.body, "Hi")
        XCTAssertEqual(r.delivered?.to, "session")
        XCTAssertEqual(r.delivered?.reopened, true)
        let skipped = try JSONDecoder().decode(PrWriteResult<PrThreadState>.self, from: Data(#"{"posted":{"id":"T","isResolved":true},"delivered":null}"#.utf8))
        XCTAssertNil(skipped.delivered)
    }

    func testEncodesAReview() throws {
        let body = PrReviewRequest(event: "REQUEST_CHANGES", body: "x", comments: [PrLineComment(path: "a.swift", line: 3, side: "RIGHT", startLine: nil, startSide: nil, body: "y")], commitId: nil, sendToSession: nil)
        let obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any]
        XCTAssertEqual(obj?["event"] as? String, "REQUEST_CHANGES")
        XCTAssertEqual((obj?["comments"] as? [[String: Any]])?.first?["line"] as? Int, 3)
    }
}
