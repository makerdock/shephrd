import Foundation
import XCTest
@testable import Shephrd

/// The per-Workspace Skills section's digest (grouping, warnings, collisions, the hide policy) and the Copy sheet's rules.
final class WorkspaceSkillsTests: XCTestCase {
    private func skill(_ name: String, _ dirs: [(ProjectSkillDir, SkillGitState, [CapabilityHarness])], collides: Bool = false) -> ProjectSkill {
        ProjectSkill(name: name, description: "", dirs: dirs.map { ProjectSkillLocation(dir: $0.0, harnesses: $0.2, gitState: $0.1) },
                     hash: "h", flags: [], provenance: nil, collidesWithUser: collides)
    }

    func testUntrackedOrIgnoredCopyWarns() {
        let tracked = skill("a", [(.claude, .tracked, [.claude])])
        let untracked = skill("b", [(.claude, .tracked, [.claude]), (.agents, .untracked, [.codex])])
        let ignored = skill("c", [(.agents, .ignored, [.codex])])
        XCTAssertNil(WorkspaceSkillsDigest.warning(tracked))
        XCTAssertEqual(WorkspaceSkillsDigest.warning(untracked), "untracked: not in cloud boxes")
        XCTAssertTrue(WorkspaceSkillsDigest.isUntracked(ignored))
    }

    func testHarnessChipsAreUniqueAndOrdered() {
        let s = skill("a", [(.agents, .tracked, [.opencode, .codex, .devin]), (.claude, .tracked, [.claude, .codex])])
        XCTAssertEqual(WorkspaceSkillsDigest.harnesses(s), [.claude, .codex, .devin, .opencode])
        XCTAssertEqual(WorkspaceSkillsDigest.dirsLine(s), ".agents/skills (tracked) · .claude/skills (tracked)")
    }

    func testProjectOrderPutsUntrackedFirstThenName() {
        let list = [skill("z", [(.claude, .tracked, [.claude])]), skill("m", [(.claude, .untracked, [.claude])]), skill("a", [(.claude, .tracked, [.claude])])]
        XCTAssertEqual(WorkspaceSkillsDigest.sortedProject(list).map(\.name), ["m", "a", "z"])
    }

    func testUserSkillsHiddenLast() {
        let list = [WorkspaceUserSkill(id: "a", name: "a", hidden: true), WorkspaceUserSkill(id: "b", name: "b", hidden: false)]
        XCTAssertEqual(WorkspaceSkillsDigest.sortedUser(list).map(\.name), ["b", "a"])
    }

    func testCollisionNamesMergeServerListAndFlags() {
        let w = WorkspaceSkills(project: [skill("x", [(.claude, .tracked, [.claude])], collides: true)], user: [], collisions: ["y", "x"], scannedAt: 0)
        XCTAssertEqual(WorkspaceSkillsDigest.collisionNames(w), ["x", "y"])
    }

    func testHidingSetsDenyAndKeepsTheRestOfThePolicy() {
        var p = WorkspaceCapabilityPolicy()
        p.mcp.deny = ["slack"]
        p.skills.deny = ["b"]
        let hidden = WorkspaceSkillsDigest.policy(p, setting: "a", hidden: true)
        XCTAssertEqual(hidden.skills.deny, ["a", "b"])
        XCTAssertEqual(hidden.mcp.deny, ["slack"])
        XCTAssertEqual(WorkspaceSkillsDigest.policy(hidden, setting: "a", hidden: false).skills.deny, ["b"])
    }

    func testCopyTargetsLeaveOutTheSource() {
        let all = [SkillWorkspaceChoice(id: "1", name: "one"), SkillWorkspaceChoice(id: "2", name: "two")]
        XCTAssertEqual(SkillCopyLogic.targets(all, excluding: "1").map(\.id), ["2"])
        XCTAssertEqual(SkillCopyLogic.targets(all, excluding: nil).count, 2)
    }

    func testCopyDefaultsAndButtons() {
        XCTAssertEqual(SkillCopyLogic.defaultDirs, [.claude])
        XCTAssertEqual(SkillCopyLogic.buttonTitle(.pr), "Open PR")
        XCTAssertEqual(SkillCopyLogic.buttonTitle(.local), "Copy")
        XCTAssertTrue(SkillCopyLogic.canSubmit(target: "2", dirs: [.claude], writes: true, busy: false))
        XCTAssertFalse(SkillCopyLogic.canSubmit(target: nil, dirs: [.claude], writes: true, busy: false))
        XCTAssertFalse(SkillCopyLogic.canSubmit(target: "2", dirs: [], writes: true, busy: false))
        XCTAssertFalse(SkillCopyLogic.canSubmit(target: "2", dirs: [.claude], writes: false, busy: false))
    }

    func testCopyRequestEncodesDirsInOrderAndTheModeOnTheWire() throws {
        let r = SkillCopyLogic.request(from: .project(workspaceId: "1", name: "n"), target: "2", dirs: [.agents, .claude], mode: .local)
        XCTAssertEqual(r.dirs, [.claude, .agents])
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(r)) as? [String: Any]
        XCTAssertEqual(json?["mode"] as? String, "local")
        XCTAssertEqual(json?["toWorkspaceId"] as? String, "2")
        XCTAssertEqual(json?["dirs"] as? [String], [".claude/skills", ".agents/skills"])
        XCTAssertEqual((json?["from"] as? [String: Any])?["kind"] as? String, "project")
    }

    func testResultLinesSayTheServersWordsOnFailure() {
        let failed = SkillCopyResult(state: .failed, branch: nil, prUrl: nil, files: [], error: "release-notes already exists in docs-site.")
        XCTAssertTrue(SkillCopyLogic.failed(failed))
        XCTAssertEqual(SkillCopyLogic.resultLine(failed), "release-notes already exists in docs-site.")
        let local = SkillCopyResult(state: .writtenLocal, branch: nil, prUrl: nil, files: ["a", "b"], error: nil)
        XCTAssertEqual(SkillCopyLogic.resultLine(local), "Copied 2 files. Untracked: not in cloud boxes.")
        XCTAssertFalse(SkillCopyLogic.failed(local))
    }

    func testWorkspaceSkillsDecode() throws {
        let json = """
        {"project":[{"name":"a","description":"d","dirs":[{"dir":".claude/skills","harnesses":["claude"],"gitState":"untracked"}],
          "hash":"h","flags":[],"collidesWithUser":false}],
         "user":[{"id":"u","name":"u","hidden":true}],"collisions":[],"scannedAt":1}
        """
        let w = try JSONDecoder().decode(WorkspaceSkills.self, from: Data(json.utf8))
        XCTAssertTrue(WorkspaceSkillsDigest.isUntracked(w.project[0]))
        XCTAssertTrue(w.user[0].hidden)
    }
}
