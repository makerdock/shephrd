import XCTest
@testable import Shephrd

/// Ideas on the wire (`Idea` in packages/shared/src/ideas.ts): a whole idea as `GET /api/ideas` sends it decodes, the
/// SSE `ideas` event decodes, a minimal idea (optional fields absent) decodes, and a status or item this build doesn't
/// know becomes `.unknown` instead of dropping the idea. `Ideas.swift` is compiled into the iPhone app too.
final class IdeaDecodingTests: XCTestCase {
    /// Shaped like the server's output for the agent-written `streamer-reaction-extension` idea (PRD done).
    static let sample = """
    {"id": "streamer-reaction-extension", "name": "Streamer Reaction",
     "pitch": "A Chrome extension that drops an AI streamer facecam onto any page.",
     "root": "/Users/u/Documents/code/expeiremnts/streamer-reaction-extension",
     "items": [
       {"id": "prd", "label": "PRD", "status": "done", "files": ["docs/PLAN.md"], "artifactId": null, "detail": null, "progress": null, "paneId": null},
       {"id": "flows", "label": "User flows", "status": "working", "files": [], "artifactId": null, "detail": "Drafting", "progress": {"done": 2, "total": 5, "current": "Onboarding"}, "paneId": "wI:p3"},
       {"id": "screens", "label": "Screens", "status": "review", "files": ["docs/SCREENS.md"], "artifactId": "art-0123456789ab", "detail": null, "progress": null, "paneId": null},
       {"id": "brand", "label": "Logo & branding", "status": "todo", "files": ["design/brand/option-1/logo.png"], "artifactId": null, "detail": null, "progress": null, "paneId": null,
        "media": ["/api/ideas/streamer-reaction-extension/files/design/brand/option-1/logo.png"]}
     ],
     "done": 1, "agentPaneId": "wI:p2",
     "brandOptions": [{"n": 1, "name": "Facecam", "tagline": "React to anything", "logoUrl": null, "palette": [{"name": "Ink", "hex": "#111111"}]}],
     "brandChoice": null,
     "estimate": {"logos": 4, "screens": 8, "images": 12, "secondsPerImage": 43, "usdPerImageApi": 0.04, "billing": "chatgpt-plan"},
     "graduatedTo": null,
     "createdAt": "2026-11-20T10:00:00.000Z", "updatedAt": "2026-11-24T09:30:00.000Z"}
    """

    func testDecodesAWholeIdea() throws {
        let idea = try JSONDecoder().decode(Idea.self, from: Data(Self.sample.utf8))
        XCTAssertEqual(idea.id, "streamer-reaction-extension")
        XCTAssertEqual(idea.done, 1)
        XCTAssertEqual(idea.items.map(\.id), [.prd, .flows, .screens, .brand])
        XCTAssertEqual(idea.items.map(\.status), [.done, .working, .review, .todo])
        XCTAssertEqual(idea.items[1].progress, IdeaProgress(done: 2, total: 5, current: "Onboarding"))
        XCTAssertEqual(idea.items[3].media.count, 1)
        XCTAssertEqual(idea.items[0].media, [], "media is absent on items without images")
        XCTAssertEqual(idea.brandOptions.first?.palette.first?.hex, "#111111")
        XCTAssertEqual(idea.estimate?.billing, "chatgpt-plan")
        XCTAssertEqual(idea.agentPaneId, "wI:p2")
        XCTAssertNil(idea.graduatedTo)
    }

    func testDecodesAMinimalIdeaAndUnknownValues() throws {
        let json = """
        {"id": "x", "name": "X", "pitch": "", "root": "/r/x", "done": 0, "createdAt": "2026-11-24T00:00:00.000Z", "updatedAt": "2026-11-24T00:00:00.000Z",
         "items": [{"id": "video", "label": "Video", "status": "rendering", "files": []}],
         "graduatedTo": {"workspaceId": null, "root": "/r/x", "at": "2026-11-24T00:00:00.000Z"}}
        """
        let idea = try JSONDecoder().decode(Idea.self, from: Data(json.utf8))
        XCTAssertEqual(idea.items.first?.id, .unknown)
        XCTAssertEqual(idea.items.first?.status, .unknown)
        XCTAssertEqual(idea.brandOptions, [])
        XCTAssertNil(idea.agentPaneId)
        XCTAssertEqual(idea.graduatedTo?.root, "/r/x")
    }

    func testDecodesTheIdeasEvent() throws {
        let json = "{\"type\": \"ideas\", \"ideas\": [\(Self.sample)]}"
        guard case .ideas(let list) = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8)) else {
            return XCTFail("not an ideas event")
        }
        XCTAssertEqual(list.map(\.id), ["streamer-reaction-extension"])
    }

    func testNewIdeaResult() throws {
        let json = "{\"idea\": \(Self.sample), \"agentError\": \"herdr is not running\"}"
        let r = try JSONDecoder().decode(NewIdeaResult.self, from: Data(json.utf8))
        XCTAssertEqual(r.agentError, "herdr is not running")
        let body = try JSONEncoder().encode(NewIdeaRequest(description: "A pet sitter app", name: nil, attachments: nil))
        XCTAssertEqual(String(decoding: body, as: UTF8.self), "{\"description\":\"A pet sitter app\"}")
    }

    func testGraduatePreviewAndResult() throws {
        let preview = try JSONDecoder().decode(GraduateIdeaPreview.self, from: Data(#"{"destination": "/Users/me/Documents/code/plant-pal", "ready": false, "reason": "Only a 4/4 idea graduates; this one is 3/4"}"#.utf8))
        XCTAssertEqual(preview.destination, "/Users/me/Documents/code/plant-pal")
        XCTAssertFalse(preview.ready)
        XCTAssertEqual(preview.reason, "Only a 4/4 idea graduates; this one is 3/4")
        let json = "{\"idea\": \(Self.sample), \"root\": \"/Users/me/Documents/code/x\", \"workspaceId\": null, \"card\": null, \"error\": \"herdr is down\"}"
        let r = try JSONDecoder().decode(GraduateIdeaResult.self, from: Data(json.utf8))
        XCTAssertNil(r.workspaceId)
        XCTAssertEqual(r.error, "herdr is down")
        XCTAssertEqual(r.root, "/Users/me/Documents/code/x")
    }
}
