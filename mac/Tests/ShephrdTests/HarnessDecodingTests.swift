import XCTest
@testable import Shephrd

/// The harness mark's data (`Agent.harness`, `Orchestrator.harness`, `WorkspaceAgentState.harness`): decoded when the
/// server sends it, falling back to herdr's kind from an older server, and never a known harness for one we don't list.
/// `Wire.swift` and `HarnessMark.swift` are shared with the iPhone app, so this covers both.
final class HarnessDecodingTests: XCTestCase {
    private func agent(_ fields: String) throws -> Agent {
        let json = #"{"paneId": "p1", "name": "Fix decode", "status": "idle", "# + fields + "}"
        return try JSONDecoder().decode(Agent.self, from: Data(json.utf8))
    }

    func testHarnessBeatsAnUndetectedKind() throws {
        let a = try agent(#""kind": "unknown", "harness": "devin""#)
        XCTAssertEqual(a.harnessId, "devin")
        XCTAssertEqual(Harness(id: a.harnessId), .devin)
    }

    func testOlderServerFallsBackToKind() throws {
        XCTAssertEqual(try agent(#""kind": "codex""#).harnessId, "codex")
        XCTAssertEqual(try agent(#""kind": "unknown""#).harnessId, AgentKind.unknown)
    }

    func testUnlistedOrUnknownHarnessIsNeutral() {
        XCTAssertNil(Harness(id: "gemini"))
        XCTAssertNil(Harness(id: AgentKind.unknown))
        XCTAssertNil(Harness(id: nil))
        XCTAssertEqual(Harness.label("gemini"), "gemini")
        XCTAssertEqual(Harness.label(AgentKind.unknown), "Unknown harness")
        XCTAssertEqual(Harness.label("claude"), "Claude Code")
        XCTAssertEqual(Harness(id: " Claude "), .claude)
    }

    func testWorkspaceAgentHarnessDecodesAndIsOptional() throws {
        let with = #"{"workspaceId": "w1", "harness": "eve", "sessionId": null, "status": "idle"}"#
        XCTAssertEqual(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(with.utf8)).harness, "eve")
        let without = #"{"workspaceId": "w1", "sessionId": null, "status": "idle"}"#
        XCTAssertNil(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(without.utf8)).harness)
    }

    func testSpawnedAgentHarness() throws {
        let json = #"{"paneId": "p2", "kind": "unknown", "harness": "opencode", "role": "task", "status": "working"}"#
        XCTAssertEqual(try JSONDecoder().decode(SpawnedAgent.self, from: Data(json.utf8)).harnessId, "opencode")
    }
}

/// `HarnessMarkData` (generated from `assets/harness/marks.json`): every harness has a mark that fits the 16-unit tile.
final class HarnessMarkDataTests: XCTestCase {
    func testEveryHarnessAndTheNeutralMarkHaveAGlyphInsideTheTile() {
        let all: [Harness?] = Harness.allCases.map { Optional($0) } + [nil]
        let tile = CGRect(x: 0, y: 0, width: 16, height: 16)
        for h in all {
            let name = h?.rawValue ?? "unknown"
            let data = HarnessGlyph.data(h)
            XCTAssertFalse(data.layers.isEmpty, "\(name): no layers")
            for i in data.layers.indices {
                let box = HarnessGlyph(harness: h, layer: i).path(in: tile).boundingRect
                XCTAssertFalse(box.isEmpty, "\(name) layer \(i): empty glyph")
                XCTAssertTrue(tile.contains(box), "\(name) layer \(i): glyph leaves the tile: \(box)")
            }
            XCTAssertGreaterThan(HarnessGlyph(harness: h).path(in: tile).boundingRect.width, 6, "\(name): glyph too small")
        }
    }

    func testOfficialMarksAreFilledAndKeptCurrentOnesStroked() {
        for h in [Harness.claude, .codex, .opencode, .eve] { XCTAssertTrue(HarnessGlyph.data(h).fill, "\(h.rawValue) is an official, filled mark") }
        XCTAssertFalse(HarnessGlyph.data(.devin).fill, "Devin has no official mark: Shephrd's own D is kept")
        XCTAssertFalse(HarnessGlyph.data(nil).fill)
        XCTAssertNil(HarnessGlyph.data(.codex).tint, "Codex follows the text colour")
        XCTAssertEqual(HarnessGlyph.data(.opencode).layers.count, 2, "OpenCode's mark is a ring and an inner block")
    }
}
