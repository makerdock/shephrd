import Foundation
import XCTest
@testable import Shephrd

/// Settings → Agent tools and the chat-header chip: the chip's counts, the drift banner, the policy toggles, and the
/// PUT body they send (the whole `WorkspaceCapabilityPolicy`, in the wire's shape).
@MainActor
final class AgentToolsTests: XCTestCase {
    func testChipCountsUsableMcpsShownSkillsAndWarnings() {
        let caps = AgentToolsSnapshot.agentFixture(workspaceId: "w1")
        let s = AgentToolsSummary(caps)
        // 5 MCPs, 2 denied; 5 skills, 1 hidden; 1 needs-auth + 1 plugin error.
        XCTAssertEqual(s, AgentToolsSummary(caps))
        XCTAssertEqual(s.mcps, 3)
        XCTAssertEqual(s.skills, 4)
        XCTAssertEqual(s.warnings, 2)
        XCTAssertEqual(s.text, "3 MCPs · 4 skills · ⚠ 2")
    }

    func testChipOmitsTheWarningWhenThereIsNone() {
        var caps = AgentToolsSnapshot.agentFixture(workspaceId: "w1")
        caps.pluginErrors = []
        caps.mcps = [AgentMcp(name: "figma", status: .connected, scope: .user)]
        caps.skills = [AgentSkill(name: "a", scope: .user, enabled: true)]
        XCTAssertEqual(AgentToolsSummary(caps).text, "1 MCP · 1 skill")
    }

    func testDriftNamesWhatEachHarnessLacksOfClaudesMcps() {
        let inv = AgentToolsSnapshot.fixture(workspaceId: "w1").inventory
        XCTAssertEqual(inv.missingClaudeMcps(in: .codex), ["gmail", "linear-server"])
        XCTAssertEqual(inv.missingClaudeMcps(in: .devin), ["figma", "gmail", "linear-server", "railway"])
        XCTAssertEqual(inv.driftLines().first, "Codex is missing 2 of your 5 Claude MCPs (gmail, linear-server)")
        XCTAssertEqual(inv.driftLines().count, 2)
    }

    func testNoDriftBannerForAHarnessWithNoConfigAtAll() {
        let only = McpHarnessEntry(present: true, enabled: true, scope: .user, transport: .stdio, command: "npx")
        let inv = CapabilityInventory(mcps: [McpInventoryEntry(name: "figma", harnesses: PerHarness(claude: only), sensitive: false)],
                                      builtAt: 0)
        XCTAssertEqual(inv.missingClaudeMcps(in: .codex), [])
        XCTAssertEqual(inv.driftLines(), [])
    }

    func testPolicyToggleAddsAndRemovesOnceAndSorts() {
        XCTAssertEqual(AgentToolsPolicy.set(["b"], "a", present: true), ["a", "b"])
        XCTAssertEqual(AgentToolsPolicy.set(["a", "b"], "a", present: true), ["a", "b"])
        XCTAssertEqual(AgentToolsPolicy.set(["a", "b"], "a", present: false), ["b"])
        XCTAssertEqual(AgentToolsPolicy.set([], "a", present: false), [])
    }

    func testThePolicyPutBodyIsTheWholePolicyInTheWireShape() throws {
        var p = WorkspaceCapabilityPolicy()
        p.mcp.deny = AgentToolsPolicy.set(p.mcp.deny, "railway", present: true)
        p.mcp.optIn = AgentToolsPolicy.set(p.mcp.optIn, "gmail", present: true)
        let req = APIClient().request("PUT", "workspaces/w1/capabilities", body: p)
        XCTAssertEqual(req.httpMethod, "PUT")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Shephrd"), "1")
        XCTAssertTrue(req.url!.path.hasSuffix("/api/workspaces/w1/capabilities"))
        let json = try JSONSerialization.jsonObject(with: req.httpBody!) as! [String: Any]
        let mcp = json["mcp"] as! [String: Any]
        XCTAssertEqual(mcp["deny"] as? [String], ["railway"])
        XCTAssertEqual(mcp["optIn"] as? [String], ["gmail"])
        XCTAssertEqual((json["skills"] as! [String: Any])["deny"] as? [String], [])
    }

    func testTheWorkspaceAgentPaneOnTheCapabilitiesRoutes() {
        XCTAssertEqual(AgentToolsChip.workspaceAgentPane("w1"), "workspace-agent:w1")
    }
}
