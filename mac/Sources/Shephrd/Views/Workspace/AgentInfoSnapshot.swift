import AppKit
import SwiftUI

/// `--render-agent-info <dir>`: the ⋯ menu's two viewers off screen from fixtures, then exits: Rules and instructions
/// (a normal Workspace; a worst case with a huge truncated CLAUDE.md and long paths; a Workspace with no repo) and Skills
/// (a normal list; 200 skills with one endless name; none). Never an on-screen window.
@MainActor
enum AgentInfoSnapshot {
    private static let playbook = InstructionPlaybook(
        global: "# Playbook\n\n## Style\n- Short answers.\n- Ask before merging.\n", workspace: "## This workspace\n- Ports: the API is on 4848.\n",
        effective: "")
    private static let brief = [
        BriefSection(id: "feature", title: "Feature Session", text: "Type: feature. Restate the goal and acceptance criteria in a line or two, build it in small verified steps."),
        BriefSection(id: "footer", title: "Footer, every Session", text: "You are a Session started by the Workspace agent in Shephrd, in your own git worktree and branch."),
    ]

    static let normal = AgentInstructions(
        workspaceId: "w", hasRepo: true,
        files: [InstructionFile(path: "CLAUDE.md", name: "CLAUDE.md", nested: false, bytes: 900,
                                content: "# shephrd\n\nNative macOS app plus a TypeScript backend.\n\n- Read `docs/overview/STRUCTURE_*.md` before you edit a package.\n- Ports: the API is on 4848.\n", truncated: false),
                InstructionFile(path: "server/AGENTS.md", name: "AGENTS.md", nested: true, bytes: 120, content: "# Server\n\nRaw `.ts` on Node 24.", truncated: false)],
        filesCapped: false, playbook: playbook, brief: brief)

    static let worst = AgentInstructions(
        workspaceId: "w", hasRepo: true,
        files: [InstructionFile(path: "CLAUDE.md", name: "CLAUDE.md", nested: false, bytes: 400_000,
                                content: (0..<400).map { "## Section \($0)\n\nA long rule line that goes on and on and on, with `code` and a path/that/never/breaks/" + String(repeating: "x", count: 80) }.joined(separator: "\n\n"),
                                truncated: true),
                InstructionFile(path: "packages/" + String(repeating: "deeply-nested-", count: 8) + "app/AGENTS.md", name: "AGENTS.md", nested: true, bytes: 10, content: "", truncated: false)],
        filesCapped: true, playbook: playbook, brief: brief)

    static let noRepo = AgentInstructions(workspaceId: "w", hasRepo: false, files: [], filesCapped: false,
                                          playbook: InstructionPlaybook(global: "", workspace: nil, effective: ""), brief: brief)

    private static func skill(_ n: Int) -> AgentSkillEntry {
        AgentSkillEntry(name: "skill-\(n)", description: "What skill \(n) does, in one line.", source: n % 5 == 0 ? .taught : .project,
                        location: n % 5 == 0 ? "Taught · workspace" : ".claude/skills/skill-\(n)")
    }
    static let normalSkills = AgentSkillList(workspaceId: "w", hasRepo: true, skills: (1...6).map(skill), chipCount: 5)
    static let manySkills = AgentSkillList(
        workspaceId: "w", hasRepo: true,
        skills: (1...200).map(skill) + [AgentSkillEntry(name: String(repeating: "never-ending-name-", count: 8), description: String(repeating: "A description that keeps going. ", count: 20), source: .project, location: ".claude/skills/" + String(repeating: "n", count: 60))], chipCount: 200 - 40 + 1)
    static let noSkills = AgentSkillList(workspaceId: "w", hasRepo: false, skills: [], chipCount: 0)

    private static func framed<V: View>(_ v: V, _ store: AppStore) -> some View {
        v.frame(width: 780, height: 520).background(Theme.sheet).environment(store)
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        func out(_ n: String) -> URL { url.appendingPathComponent("\(n).png") }
        SkillsSnapshot.render(framed(InstructionsViewer(info: normal), store), to: out("agent-info-rules"))
        SkillsSnapshot.render(framed(InstructionsViewer(info: worst), store), to: out("agent-info-rules-worst"))
        SkillsSnapshot.render(framed(InstructionsViewer(info: noRepo), store), to: out("agent-info-rules-norepo"))
        SkillsSnapshot.render(framed(SkillsViewer(workspaceId: "w", list: normalSkills), store), to: out("agent-info-skills"))
        SkillsSnapshot.render(framed(SkillsViewer(workspaceId: "w", list: manySkills), store), to: out("agent-info-skills-many"))
        SkillsSnapshot.render(framed(SkillsViewer(workspaceId: "w", list: noSkills), store), to: out("agent-info-skills-none"))
        SkillsSnapshot.render(WorkspaceHeaderMenu(page: .constant(nil), drawerOpen: .constant(false)).padding(20).background(Theme.sheet), to: out("agent-info-menu-button"))
        exit(0)
    }
}
