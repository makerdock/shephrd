import Foundation
import XCTest
@testable import Shephrd

/// Agent tools: every wire type in packages/shared/src/capabilities.ts decodes from the server's JSON shape.
final class CapabilitiesDecodingTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private let inventoryJSON = """
    {"mcps":[
      {"name":"figma","harnesses":{"claude":{"present":true,"enabled":true,"scope":"user","transport":"http","command":null},
       "codex":{"present":true,"enabled":false,"scope":"user","transport":"stdio","command":"npx"}},
       "sensitive":true,"sensitiveReasons":["external-write","holds-secrets"]},
      {"name":"plugin:shephrd:shephrd","harnesses":{"claude":{"present":true,"enabled":true,"scope":"plugin","transport":"stdio","command":"node"}},
       "sensitive":false,"sensitiveReasons":[]}],
     "skills":[{"name":"fleet-task","harnesses":{"claude":"user","devin":"user"}}],
     "errors":["codex: `codex mcp list --json` failed"],"builtAt":1764000000000}
    """

    func testDecodesTheInventory() throws {
        let inv = try decode(CapabilityInventory.self, inventoryJSON)
        XCTAssertEqual(inv.mcps.count, 2)
        let figma = inv.mcps[0]
        XCTAssertEqual(figma.id, "figma")
        XCTAssertEqual(figma.harnesses.claude?.transport, .http)
        XCTAssertNil(figma.harnesses.claude?.command)
        XCTAssertEqual(figma.harnesses.codex?.command, "npx")
        XCTAssertEqual(figma.harnesses.codex?.enabled, false)
        XCTAssertNil(figma.harnesses.devin)
        XCTAssertEqual(figma.harnesses.present.map(\.harness), [.claude, .codex])
        XCTAssertEqual(figma.sensitiveReasons, [.externalWrite, .holdsSecrets])
        XCTAssertEqual(inv.mcps[1].harnesses.claude?.scope, .plugin)
        XCTAssertEqual(inv.skills.first?.harnesses.claude, .user)
        XCTAssertEqual(inv.skills.first?.harnesses.devin, .user)
        XCTAssertNil(inv.skills.first?.harnesses.codex)
        XCTAssertEqual(inv.errors.count, 1)
        XCTAssertEqual(inv.builtAt, 1764000000000)
    }

    func testDecodesWorkspaceCapabilitiesAndRoundTripsThePolicy() throws {
        let json = #"{"workspaceId":"w1","policy":{"mcp":{"deny":["figma"],"optIn":["ledgerly"]},"skills":{"deny":["ship"]}},"inventory":"# + inventoryJSON + "}"
        let wc = try decode(WorkspaceCapabilities.self, json)
        XCTAssertEqual(wc.workspaceId, "w1")
        XCTAssertEqual(wc.policy.mcp.deny, ["figma"])
        XCTAssertEqual(wc.policy.mcp.optIn, ["ledgerly"])
        XCTAssertEqual(wc.policy.skills.deny, ["ship"])
        XCTAssertEqual(wc.inventory.mcps.count, 2)

        // The PUT body: the policy encodes back to the same shape.
        let back = try decode(WorkspaceCapabilityPolicy.self, String(decoding: try JSONEncoder().encode(wc.policy), as: UTF8.self))
        XCTAssertEqual(back, wc.policy)
        // The default ("inherit") is all empty.
        let inherit = try decode(WorkspaceCapabilityPolicy.self, #"{"mcp":{"deny":[],"optIn":[]},"skills":{"deny":[]}}"#)
        XCTAssertEqual(inherit, WorkspaceCapabilityPolicy())
    }

    func testDecodesAgentCapabilitiesAndTheSseEvent() throws {
        let json = """
        {"type":"capabilities","agent":{"paneId":"workspace-agent:w1","workspaceId":"w1","harness":"claude",
         "mcps":[{"name":"figma","status":"connected","scope":"user"},{"name":"linear","status":"needs-auth","scope":"user"},
                 {"name":"ledgerly","status":"denied","scope":"user","sensitive":true},{"name":"x","status":"brand-new","scope":"elsewhere"}],
         "skills":[{"name":"fleet-task","scope":"user","enabled":true},{"name":"ship","scope":"plugin","enabled":false}],
         "pluginErrors":["vercel: failed to load"],"observedAt":1764000000000,"source":"live"}}
        """
        let ev = try decode(ServerEvent.self, json)
        guard case .capabilities(let a) = ev else { return XCTFail("expected capabilities, got \(ev)") }
        XCTAssertEqual(a.paneId, "workspace-agent:w1")
        XCTAssertEqual(a.harness, .claude)
        XCTAssertEqual(a.mcps.map(\.status), [.connected, .needsAuth, .denied, .unknown])
        XCTAssertEqual(a.mcps[2].sensitive, true)
        XCTAssertNil(a.mcps[0].sensitive)
        XCTAssertEqual(a.mcps[3].scope, .unknown)
        XCTAssertEqual(a.skills.map(\.enabled), [true, false])
        XCTAssertEqual(a.pluginErrors, ["vercel: failed to load"])
        XCTAssertEqual(a.source, .live)

        let session = try decode(AgentCapabilities.self,
            #"{"paneId":"w1:p3","workspaceId":"w1","harness":"opencode","mcps":[],"skills":[],"pluginErrors":[],"observedAt":1,"source":"config"}"#)
        XCTAssertEqual(session.harness, .opencode)
        XCTAssertEqual(session.source, .config)
    }

    func testDecodesTheSkillsLinkStatus() throws {
        let json = """
        {"linked":true,"toLink":[{"name":"ship","target":"/Users/me/.agents/skills/ship","source":"/Users/me/.claude/skills/ship"}],
         "skipped":["fleet-task"],"made":[{"name":"review","target":"/Users/me/.agents/skills/review","source":"/Users/me/.claude/skills/review"}]}
        """
        let s = try decode(SkillLinkStatus.self, json)
        XCTAssertTrue(s.linked)
        XCTAssertEqual(s.toLink.first?.id, "ship")
        XCTAssertEqual(s.toLink.first?.target, "/Users/me/.agents/skills/ship")
        XCTAssertEqual(s.skipped, ["fleet-task"])
        XCTAssertEqual(s.made.first?.source, "/Users/me/.claude/skills/review")
    }
}
