import Foundation
import XCTest
@testable import Shephrd

/// Settings → Skills: the overview and the SSE `skills` event decode, a 409 means "review again", and read-only or remote
/// callers never see a write control.
final class SkillsStoreTests: XCTestCase {
    private let overviewJSON = """
    {"installed":[{"id":"demo","name":"demo","description":"d","scope":"user","state":"pending-review",
      "source":{"kind":"skills.sh","repo":"acme/skills","skillId":"demo","path":"demo","ref":"3f9c2d71a0b84e5c96d1e7f20a5b8c4d6e9f1a23"},
      "hash":"aa","cloud":true,"flags":[{"kind":"script","path":"run.sh","note":"x"}],
      "update":{"ref":"b81e04c7d2a9f3561c0e8d47a2f6b9035e1c7d48","hash":"bb","foundAt":1}}],
     "harnessRoots":{"claude":{"user":["~/.claude/skills"],"project":[".claude/skills"]}},"builtAt":1}
    """

    func testDecodesTheOverviewAndTheSseEvent() throws {
        let o = try JSONDecoder().decode(SkillsOverview.self, from: Data(overviewJSON.utf8))
        XCTAssertEqual(o.installed[0].state, .pendingReview)
        XCTAssertEqual(o.installed[0].update?.ref.count, 40)
        XCTAssertEqual(o.harnessRoots.claude?.user, ["~/.claude/skills"])
        let ev = try JSONDecoder().decode(ServerEvent.self, from: Data("{\"type\":\"skills\",\"skills\":\(overviewJSON)}".utf8))
        guard case .skills(let got) = ev else { return XCTFail("expected skills, got \(ev)") }
        XCTAssertEqual(got, o)
    }

    func testReviewDecodesSkillMdAndDiff() throws {
        let json = """
        {"skill":\(try skillJSON()),"files":[{"path":"SKILL.md","size":10},{"path":"run.sh","size":5,"flag":{"kind":"script","note":"n"}}],
         "flags":[],"skillMd":"# hi","diffFrom":{"ref":"r","hash":"h","changed":[{"path":"a","status":"added"}]}}
        """
        let r = try JSONDecoder().decode(SkillReview.self, from: Data(json.utf8))
        XCTAssertEqual(r.skillMd, "# hi")
        XCTAssertEqual(r.files[1].flag?.kind, .script)
        XCTAssertEqual(r.diffFrom?.changed.first?.status, .added)
    }

    private func skillJSON() throws -> String {
        let o = try JSONDecoder().decode(SkillsOverview.self, from: Data(overviewJSON.utf8))
        return String(data: try JSONEncoder().encode(o.installed[0]), encoding: .utf8)!
    }

    func testA409MeansReviewAgain() {
        let stale = APIClient.APIError.http(status: 409, body: "{\"error\":\"the skill changed since it was reviewed; review it again\"}")
        XCTAssertTrue(SkillsLogic.isStaleReview(stale))
        XCTAssertEqual(SkillsLogic.message(for: stale), "The skill changed, review again.")
        let other = APIClient.APIError.http(status: 400, body: "{\"error\":\"bad repo\"}")
        XCTAssertFalse(SkillsLogic.isStaleReview(other))
        XCTAssertEqual(SkillsLogic.message(for: other), "Bad repo")
    }

    func testWriteControlsFollowRemoteAndReadOnly() {
        XCTAssertTrue(SkillsLogic.canWrite(remote: false, readOnly: false))
        XCTAssertFalse(SkillsLogic.canWrite(remote: true, readOnly: false))
        XCTAssertFalse(SkillsLogic.canWrite(remote: false, readOnly: true))
        XCTAssertTrue(SkillsLogic.canDisableOrRemove(readOnly: false))
        XCTAssertFalse(SkillsLogic.canDisableOrRemove(readOnly: true))
    }

    func testReadOnlyClientDropsWrites() async {
        APIClient.readOnly = true
        defer { APIClient.readOnly = false }
        let api = APIClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: nil, fingerprint: nil, isRemote: false)
        do {
            _ = try await api.disableSkill(id: "demo")
            XCTFail("a write should be dropped")
        } catch let e as URLError {
            XCTAssertEqual(e.code, .cancelled)
        } catch { XCTFail("unexpected \(error)") }
    }

    func testWritesCarryTheShephrdHeader() {
        let api = APIClient(baseURL: URL(string: "http://127.0.0.1:4848/api")!, token: nil, fingerprint: nil, isRemote: false)
        XCTAssertEqual(api.request("POST", "skills/demo/enable").value(forHTTPHeaderField: "X-Shephrd"), "1")
        XCTAssertNil(api.request("GET", "skills").value(forHTTPHeaderField: "X-Shephrd"))
    }

    func testImportParsingAndLabels() {
        XCTAssertEqual(SkillsLogic.parseImport(" acme/skills "), .repo(repo: "acme/skills", skillId: nil, path: nil, ref: nil))
        XCTAssertEqual(SkillsLogic.parseImport("https://github.com/acme/skills/demo"), .repo(repo: "acme/skills", skillId: "demo", path: nil, ref: nil))
        XCTAssertNil(SkillsLogic.parseImport("acme"))
        XCTAssertNil(SkillsLogic.parseImport("a b/c"))
        XCTAssertEqual(SkillsLogic.shortSha(String(repeating: "ab", count: 20)), "abababa")
        XCTAssertEqual(SkillsLogic.stateLabel(.pendingReview), "Needs review")
        XCTAssertEqual(SkillsLogic.size(2048), "2.0 KB")
    }

    @MainActor func testInstalledOrderPutsReviewsAndUpdatesFirst() {
        let a = SkillsSnapshot.skill("zeta", "", state: .pendingReview)
        let b = SkillsSnapshot.skill("alpha", "", state: .enabled)
        let c = SkillsSnapshot.skill("mid", "", state: .enabled, update: true)
        XCTAssertEqual(SkillsLogic.sorted([b, c, a]).map(\.name), ["zeta", "mid", "alpha"])
    }
}
