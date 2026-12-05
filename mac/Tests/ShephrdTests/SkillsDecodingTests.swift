import Foundation
import XCTest
@testable import Shephrd

/// Skills: every wire type in packages/shared/src/skills.ts decodes from the server's JSON shape and round-trips.
final class SkillsDecodingTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private let sha = String(repeating: "a", count: 40)

    private var installedJSON: String {
        """
        {"id":"vercel-labs-skills-find-skills","name":"find-skills","description":"Find skills","scope":"user","state":"pending-review",
         "source":{"kind":"skills.sh","repo":"vercel-labs/skills","skillId":"find-skills","path":"skills/find-skills","ref":"\(sha)","requestedRef":"main"},
         "hash":"h1","cloud":true,
         "flags":[{"kind":"allowed-tools","note":"asks for Bash"},{"kind":"from-the-future","path":"x","note":"n"}],
         "audits":{"genTrust":{"verdict":"Pass"},"snyk":{"verdict":"Warn","alerts":2},"fetchedAt":1764000000000},
         "update":{"ref":"\(sha)","hash":"h2","foundAt":1764000001000}}
        """
    }

    func testDecodesAnInstalledSkill() throws {
        let s = try decode(InstalledSkill.self, installedJSON)
        XCTAssertEqual(s.state, .pendingReview)
        XCTAssertEqual(s.source.kind, .skillsSh)
        XCTAssertEqual(s.source.requestedRef, "main")
        XCTAssertNil(s.source.treeSha)
        XCTAssertNil(s.reviewedHash)
        XCTAssertEqual(s.flags.map(\.kind), [.allowedTools, .unknown])
        XCTAssertEqual(s.audits?.snyk?.alerts, 2)
        XCTAssertNil(s.audits?.socket)
        XCTAssertEqual(s.update?.hash, "h2")
        let again = try decode(InstalledSkill.self, String(decoding: try JSONEncoder().encode(s), as: UTF8.self))
        XCTAssertEqual(again, s)
    }

    func testDecodesTheOverview() throws {
        let o = try decode(SkillsOverview.self, """
        {"installed":[\(installedJSON)],"harnessRoots":{"claude":{"user":["~/.claude/skills"],"project":[".claude/skills"]}},"builtAt":1}
        """)
        XCTAssertEqual(o.installed.count, 1)
        XCTAssertEqual(o.harnessRoots.claude?.project, [".claude/skills"])
        XCTAssertNil(o.harnessRoots.codex)
    }

    func testDecodesWorkspaceSkills() throws {
        let w = try decode(WorkspaceSkills.self, """
        {"project":[{"name":"deploy","description":"d","dirs":[{"dir":".agents/skills","harnesses":["codex","devin"],"gitState":"untracked"},
          {"dir":".opencode/skills","harnesses":[],"gitState":"tracked"}],
          "hash":"h","flags":[{"kind":"symlink","path":"lib","note":"points outside the skill"}],"collidesWithUser":true}],
         "user":[{"id":"u1","name":"find-skills","hidden":true}],"collisions":["deploy"],"scannedAt":2}
        """)
        XCTAssertEqual(w.project[0].dirs[0].dir, .agents)
        XCTAssertEqual(w.project[0].dirs[0].harnesses, [.codex, .devin])
        XCTAssertEqual(w.project[0].dirs[0].gitState, .untracked)
        XCTAssertEqual(w.project[0].dirs[1].dir, .opencode)
        XCTAssertEqual(w.project[0].flags.map(\.kind), [.symlink])
        XCTAssertNil(w.project[0].provenance)
        XCTAssertTrue(w.user[0].hidden)
    }

    func testDecodesTheCatalog() throws {
        let r = try decode(CatalogResult.self, #"{"skills":[{"id":"a/b/c","source":"a/b","skillId":"c","name":"c","installs":12}],"count":1,"stale":true}"#)
        XCTAssertEqual(r.skills[0].installs, 12)
        XCTAssertEqual(r.stale, true)
        let d = try decode(CatalogDetail.self, #"{"id":"a/b/c","source":"a/b","skillId":"c","name":"c","installs":12,"stars":5,"firstSeen":"2026-01-01"}"#)
        XCTAssertEqual(d.stars, 5)
        XCTAssertNil(d.audits)
    }

    func testDecodesAReview() throws {
        let r = try decode(SkillReview.self, """
        {"skill":\(installedJSON),"files":[{"path":"SKILL.md","size":10},{"path":"run.sh","size":3,"flag":{"kind":"shebang","note":"n"}}],
         "flags":[],"diffFrom":{"ref":"\(sha)","hash":"h0","changed":[{"path":"run.sh","status":"added"}]}}
        """)
        XCTAssertEqual(r.files[1].flag?.kind, .shebang)
        XCTAssertEqual(r.diffFrom?.changed.first?.status, .added)
    }

    func testRequestsEncodeToTheWireShape() throws {
        func json<T: Encodable>(_ v: T) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(v)) as! [String: Any]
        }
        let imp = try json(SkillImportRequest(source: .repo(repo: "a/b", skillId: "c", path: nil, ref: nil)))
        XCTAssertEqual((imp["source"] as? [String: Any])?["repo"] as? String, "a/b")
        XCTAssertNil((imp["source"] as? [String: Any])?["path"])
        let ws = try decode(SkillImportRequest.self, #"{"source":{"workspaceId":"w","name":"deploy"}}"#)
        XCTAssertEqual(ws.source, .workspace(workspaceId: "w", name: "deploy"))

        let copy = try json(SkillCopyRequest(from: .user(id: "u1"), toWorkspaceId: "w2", dirs: [.claude, .agents], mode: .pr))
        XCTAssertEqual((copy["from"] as? [String: Any])?["kind"] as? String, "user")
        XCTAssertEqual(copy["dirs"] as? [String], [".claude/skills", ".agents/skills"])
        XCTAssertEqual(copy["mode"] as? String, "pr")
        let back = try decode(SkillCopyRequest.self, #"{"from":{"kind":"project","workspaceId":"w","name":"n"},"toWorkspaceId":"w2","dirs":[".agents/skills"],"mode":"local"}"#)
        XCTAssertEqual(back.from, .project(workspaceId: "w", name: "n"))
        XCTAssertEqual(back.mode, .local)

        let en = try json(SkillEnableRequest(reviewedHash: "h", cloud: nil))
        XCTAssertEqual(en["reviewedHash"] as? String, "h")
        XCTAssertNil(en["cloud"])
    }

    func testDecodesACopyResult() throws {
        let r = try decode(SkillCopyResult.self, #"{"state":"pr-opened","branch":"b","prUrl":"https://x/pr/1","files":[".claude/skills/n/SKILL.md"]}"#)
        XCTAssertEqual(r.state, .prOpened)
        XCTAssertNil(r.error)
        XCTAssertEqual(try decode(SkillCopyResult.self, #"{"state":"nope","files":[]}"#).state, .unknown)
    }
}
