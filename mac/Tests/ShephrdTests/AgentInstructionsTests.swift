import XCTest
@testable import Shephrd

/// The ⋯ menu's viewers' wire types and pure parts (Models/AgentInstructions.swift).
@MainActor
final class AgentInstructionsTests: XCTestCase {
    func testDecodesTheServerPayload() throws {
        let json = """
        {"workspaceId":"w1","hasRepo":true,"filesCapped":false,
         "files":[{"path":"CLAUDE.md","name":"CLAUDE.md","nested":false,"bytes":5,"content":"# Hi","truncated":false}],
         "playbook":{"global":"g","workspace":null,"effective":"g"},
         "brief":[{"id":"feature","title":"Feature Session","text":"Type: feature."}]}
        """
        let i = try JSONDecoder().decode(AgentInstructions.self, from: Data(json.utf8))
        XCTAssertEqual(i.files.first?.path, "CLAUDE.md")
        XCTAssertNil(i.playbook.workspace)
    }

    func testDocsListRepoFilesThenPlaybooksThenBrief() {
        let i = AgentInfoSnapshot.normal
        let docs = AgentInstructionsLogic.docs(i)
        XCTAssertEqual(docs.map(\.group), [.repo, .repo, .playbook, .playbook, .brief, .brief])
        XCTAssertEqual(docs[2].id, "playbook:workspace")
        XCTAssertFalse(docs.last!.markdown)
    }

    func testNoWorkspacePlaybookMeansOnlyTheGlobalOne() {
        var i = AgentInfoSnapshot.normal
        i.playbook.workspace = "  \n"
        XCTAssertEqual(AgentInstructionsLogic.docs(i).filter { $0.group == .playbook }.map(\.id), ["playbook:global"])
    }

    func testFilterMatchesNameDescriptionAndLocation() {
        let s = [AgentSkillEntry(name: "deploy", description: "Ship it", source: .project, location: ".claude/skills/deploy"),
                 AgentSkillEntry(name: "notes", description: "Release notes", source: .taught, location: "Taught · workspace")]
        XCTAssertEqual(AgentInstructionsLogic.filter(s, query: "SHIP").map(\.name), ["deploy"])
        XCTAssertEqual(AgentInstructionsLogic.filter(s, query: "taught").map(\.name), ["notes"])
        XCTAssertEqual(AgentInstructionsLogic.filter(s, query: " ").count, 2)
    }
}
