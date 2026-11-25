import Foundation
import XCTest
@testable import Shephrd

/// The Agent tools list's layout (`AgentToolsDigest`) and its switches over the Workspace policy (`AgentToolsSwitch`),
/// shared by the Mac popover and the iPhone sheet.
@MainActor
final class AgentToolsDigestTests: XCTestCase {
    private let busy = AgentToolsSnapshot.busyAgentFixture(workspaceId: "w1")

    func testProblemsFoldIntoOneLineAndUnconnectedClaudeAiConnectorsAreNotProblems() {
        let d = AgentToolsDigest(busy)
        XCTAssertEqual(d.problemLine, "2 need sign-in · 4 failed")
        XCTAssertEqual(d.problems.map(\.name), ["compos", "gbrain", "linear-server", "nia", "plugin:vercel:vercel", "solo"])
        XCTAssertEqual(d.notConnected.count, 4)
        XCTAssertTrue(d.notConnected.allSatisfy(\.isClaudeAiConnector))
        XCTAssertEqual(d.active.count, 12)
        XCTAssertEqual(d.mcpCount, 22)
        // The chip counts the same problems.
        XCTAssertEqual(AgentToolsSummary(busy).warnings, 6)
    }

    func testAnOlderServerScopesConnectorsUserSoTheNamePrefixCounts() {
        let m = AgentMcp(name: "claude.ai Gmail", status: .needsAuth, scope: .user)
        XCTAssertTrue(m.isUnconnectedConnector)
        XCTAssertFalse(m.isProblem)
        XCTAssertTrue(AgentMcp(name: "claude.ai Gmail", status: .failed, scope: .claudeai).isProblem)
    }

    func testNoProblemLineWhenNothingIsWrong() {
        var caps = busy
        caps.mcps = caps.mcps.filter { $0.status == .connected }
        XCTAssertNil(AgentToolsDigest(caps).problemLine)
        XCTAssertEqual(AgentToolsDigest.problemLine([], pluginErrors: 1), "1 plugin error")
        XCTAssertEqual(AgentToolsDigest.problemLine([AgentMcp(name: "x", status: .needsAuth, scope: .user)], pluginErrors: 0),
                       "1 needs sign-in")
    }

    func testSkillsGroupByPluginWithYourOwnFirstThenBiggest() {
        let d = AgentToolsDigest(busy)
        XCTAssertEqual(d.skillGroups.map(\.title), ["Your skills", "posthog", "vercel", "anthropic-skills", "wonder", "composio"])
        XCTAssertEqual(d.skillGroups.map(\.skills.count), [104, 150, 32, 15, 3, 2])
        XCTAssertEqual(d.skillCount, 306)
        let vercel = d.skillGroups.first { $0.id == "vercel" }!
        XCTAssertEqual(AgentToolsDigest.shortName(vercel.skills[0]), "ai-sdk")
    }

    func testProjectSkillsGetTheirOwnGroup() {
        let groups = AgentToolsDigest.group([AgentSkill(name: "a", scope: .project, enabled: true),
                                             AgentSkill(name: "b", scope: .user, enabled: true)])
        XCTAssertEqual(groups.map(\.title), ["Your skills", "This project"])
    }

    func testSearchFiltersServersSkillsAndGroups() {
        let d = AgentToolsDigest(busy, query: "VERCEL")
        XCTAssertEqual(d.problems.map(\.name), ["plugin:vercel:vercel"])
        XCTAssertTrue(d.active.isEmpty)
        XCTAssertFalse(d.hasServerSection, "no empty \"MCP servers\" header when only a problem matches")
        XCTAssertEqual(d.skillGroups.map(\.id), ["vercel"])
        XCTAssertTrue(AgentToolsDigest(busy, query: "no-such-thing").isEmpty)
    }

    func testServerSwitchDeniesAndOptsSensitiveOnesBackIn() {
        let figma = AgentMcp(name: "figma", status: .connected, scope: .user)
        var p = WorkspaceCapabilityPolicy()
        XCTAssertTrue(AgentToolsSwitch.isOn(figma, p))
        p = AgentToolsSwitch.setting(figma, on: false, in: p)
        XCTAssertEqual(p.mcp.deny, ["figma"])
        XCTAssertFalse(AgentToolsSwitch.isOn(figma, p))
        p = AgentToolsSwitch.setting(figma, on: true, in: p)
        XCTAssertEqual(p.mcp.deny, [])

        // Off for a Session because it's sensitive: on means opting it in.
        let gmail = AgentMcp(name: "gmail", status: .denied, scope: .user, sensitive: true)
        XCTAssertFalse(AgentToolsSwitch.isOn(gmail, WorkspaceCapabilityPolicy()))
        let opted = AgentToolsSwitch.setting(gmail, on: true, in: WorkspaceCapabilityPolicy())
        XCTAssertEqual(opted.mcp.optIn, ["gmail"])
        XCTAssertTrue(AgentToolsSwitch.isOn(gmail, opted))
    }

    func testGroupSwitchHidesAndShowsEverySkillInIt() {
        let vercel = AgentToolsDigest(busy).skillGroups.first { $0.id == "vercel" }!
        let hidden = AgentToolsSwitch.setting(vercel.skills, on: false, in: WorkspaceCapabilityPolicy())
        XCTAssertEqual(hidden.skills.deny.count, 32)
        XCTAssertFalse(AgentToolsSwitch.isOn(vercel, hidden))
        let one = AgentToolsSwitch.setting([vercel.skills[0]], on: true, in: hidden)
        XCTAssertTrue(AgentToolsSwitch.isOn(vercel, one), "a group is on while any of its skills is")
        XCTAssertEqual(AgentToolsSwitch.setting(vercel.skills, on: true, in: one).skills.deny, [])
    }

    func testPendingRestartWhenThePolicyDiffersFromWhatTheAgentLoaded() {
        XCTAssertFalse(AgentToolsSwitch.pendingRestart(busy, WorkspaceCapabilityPolicy()))
        var p = WorkspaceCapabilityPolicy()
        p.mcp.deny = ["figma"]
        XCTAssertTrue(AgentToolsSwitch.pendingRestart(busy, p))
        p = WorkspaceCapabilityPolicy()
        p.skills.deny = ["fleet-task"]
        XCTAssertTrue(AgentToolsSwitch.pendingRestart(busy, p))
    }

    func testClaudeAiScopeDecodes() throws {
        let m = try JSONDecoder().decode(AgentMcp.self, from: Data(#"{"name":"claude.ai Gmail","status":"needs-auth","scope":"claudeai"}"#.utf8))
        XCTAssertEqual(m.scope, .claudeai)
        XCTAssertTrue(m.isUnconnectedConnector)
    }
}
