import AppKit
import SwiftUI

/// `--render-workspace-skills <dir>`: the per-Workspace Skills section (an untracked warning and a collision) and the Copy
/// sheet (form, a PR result, a failure in the server's words) off screen from fixtures, then exits. Never an on-screen window.
@MainActor
enum WorkspaceSkillsSnapshot {
    static let workspaces = [
        SkillWorkspaceChoice(id: "w-shephrd", name: "shephrd"),
        SkillWorkspaceChoice(id: "w-docs", name: "docs-site"),
        SkillWorkspaceChoice(id: "w-api", name: "billing-api"),
    ]

    private static func loc(_ dir: ProjectSkillDir, _ git: SkillGitState, _ h: [CapabilityHarness]) -> ProjectSkillLocation {
        ProjectSkillLocation(dir: dir, harnesses: h, gitState: git)
    }

    static var skills: WorkspaceSkills {
        WorkspaceSkills(
            project: [
                ProjectSkill(name: "release-notes", description: "Draft release notes from merged PRs.",
                             dirs: [loc(.claude, .tracked, [.claude]), loc(.agents, .tracked, [.codex, .devin, .opencode])],
                             hash: String(repeating: "c3", count: 32), flags: [], provenance: nil, collidesWithUser: false),
                ProjectSkill(name: "deploy-checklist", description: "Steps before a production deploy.",
                             dirs: [loc(.claude, .untracked, [.claude])], hash: String(repeating: "d4", count: 32),
                             flags: [SkillFlag(kind: .script, path: "scripts/check.sh", note: "runs a shell script")],
                             provenance: nil, collidesWithUser: false),
                ProjectSkill(name: "frontend-design", description: "Distinctive, production-grade frontend interfaces.",
                             dirs: [loc(.agents, .tracked, [.codex, .devin, .opencode])], hash: String(repeating: "e5", count: 32),
                             flags: [], provenance: nil, collidesWithUser: true),
            ],
            user: [
                WorkspaceUserSkill(id: "frontend-design", name: "frontend-design", hidden: false),
                WorkspaceUserSkill(id: "pdf", name: "pdf", hidden: false),
                WorkspaceUserSkill(id: "react-best-practices", name: "react-best-practices", hidden: true),
            ],
            collisions: ["frontend-design"], scannedAt: 0)
    }

    static let projectSource = SkillCopySheet.Source(
        name: "release-notes", description: "Draft release notes from merged PRs.",
        from: .project(workspaceId: "w-shephrd", name: "release-notes"), label: "Project skill in shephrd", workspaceId: "w-shephrd")

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        let section = WorkspaceSkillsSection(workspaces: workspaces, selected: "w-shephrd", skills: skills)
        SkillsSnapshot.render(SkillsSettingsView(tab: .workspace, snapshot: true, workspaceSection: section).environment(store),
                              to: url.appendingPathComponent("workspace-skills.png"))
        SkillsSnapshot.render(SkillCopySheet(source: projectSource, workspaces: workspaces, target: "w-docs", dirs: [.claude], mode: .pr).environment(store),
                              to: url.appendingPathComponent("skill-copy-pr.png"))
        SkillsSnapshot.render(SkillCopySheet(source: projectSource, workspaces: workspaces, target: "w-docs", dirs: [.claude, .agents], mode: .local).environment(store),
                              to: url.appendingPathComponent("skill-copy-local.png"))
        let ok = SkillCopyResult(state: .prOpened, branch: "shephrd/skill-release-notes", prUrl: "https://github.com/acme/docs-site/pull/41",
                                 files: [".claude/skills/release-notes/SKILL.md", ".claude/skills/release-notes/references/format.md"], error: nil)
        SkillsSnapshot.render(SkillCopySheet(source: projectSource, workspaces: workspaces, target: "w-docs", dirs: [.claude], mode: .pr, result: ok).environment(store),
                              to: url.appendingPathComponent("skill-copy-result.png"))
        SkillsSnapshot.render(SkillCopySheet(source: projectSource, workspaces: workspaces, target: "w-api", dirs: [.claude], mode: .pr,
                                             error: "billing-api has no GitHub origin, so there is nowhere to open a PR. Use Local only.").environment(store),
                              to: url.appendingPathComponent("skill-copy-error.png"))
        exit(0)
    }
}
