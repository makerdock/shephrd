import AppKit
import SwiftUI

/// `--render-skills <dir>`: Settings → Skills (Installed, Browse, Harness folders) and the Review sheets (a flagged
/// file, an update) off screen from fixture data, then exits. Never a window on screen (`cacheDisplay`, like the other
/// `--render-…` snapshots).
@MainActor
enum SkillsSnapshot {
    private static let sha = "3f9c2d71a0b84e5c96d1e7f20a5b8c4d6e9f1a23"
    private static let newSha = "b81e04c7d2a9f3561c0e8d47a2f6b9035e1c7d48"

    static func skill(_ name: String, _ desc: String, state: SkillState, repo: String? = "vercel-labs/agent-skills", cloud: Bool = true,
                      update: Bool = false, flags: [SkillFlag] = [], kind: SkillSourceKind = .skillsSh) -> InstalledSkill {
        InstalledSkill(
            id: name, name: name, description: desc, scope: .user, state: state,
            source: SkillSource(kind: kind, repo: repo, skillId: name, path: "skills/\(name)", ref: kind == .builtin ? "" : sha),
            hash: String(repeating: "a1", count: 32), reviewedHash: state == .enabled ? String(repeating: "a1", count: 32) : nil,
            cloud: cloud, flags: flags,
            audits: SkillAudits(genTrust: SkillAuditVerdict(verdict: "Pass"), socket: SkillAuditVerdict(verdict: "0 alerts", alerts: 0),
                                snyk: SkillAuditVerdict(verdict: "Low risk"), fetchedAt: 0),
            update: update ? SkillUpdateInfo(ref: newSha, hash: String(repeating: "b2", count: 32), foundAt: 0) : nil)
    }

    static var overview: SkillsOverview {
        let script = SkillFlag(kind: .script, path: "scripts/setup.sh", note: "runs a shell script")
        return SkillsOverview(
            installed: [
                skill("web-design-guidelines", "Review UI code against web interface guidelines.", state: .pendingReview, flags: [script]),
                skill("react-best-practices", "React and Next.js performance rules.", state: .enabled, update: true),
                skill("frontend-design", "Distinctive, production-grade frontend interfaces.", state: .enabled, repo: "anthropics/skills"),
                skill("pdf", "Read, fill and merge PDF files.", state: .disabled, repo: "anthropics/skills", cloud: false),
                skill("fleet-task", "Implement one ticket in a worktree.", state: .enabled, repo: nil, kind: .builtin),
            ],
            harnessRoots: PerHarness(
                claude: SkillHarnessRoots(user: ["~/.claude/skills"], project: [".claude/skills"]),
                codex: SkillHarnessRoots(user: ["~/.codex/skills", "~/.agents/skills"], project: [".agents/skills"]),
                devin: SkillHarnessRoots(user: ["~/.config/devin/skills", "~/.config/cognition/skills", "~/.agents/skills"],
                                         project: [".devin/skills", ".cognition/skills", ".agents/skills"])),
            builtAt: 0)
    }

    private static let audits = SkillAudits(genTrust: SkillAuditVerdict(verdict: "Pass"), socket: SkillAuditVerdict(verdict: "1 alert", alerts: 1),
                                            snyk: SkillAuditVerdict(verdict: "Low risk"), fetchedAt: 0)

    static var catalog: CatalogResult {
        CatalogResult(skills: [
            CatalogSkill(id: "vercel-labs/agent-skills/web-design-guidelines", source: "vercel-labs/agent-skills", skillId: "web-design-guidelines", name: "web-design-guidelines", installs: 48200),
            CatalogSkill(id: "anthropics/skills/frontend-design", source: "anthropics/skills", skillId: "frontend-design", name: "frontend-design", installs: 31500),
            CatalogSkill(id: "anthropics/skills/pdf", source: "anthropics/skills", skillId: "pdf", name: "pdf", installs: 9800),
        ], count: 3, stale: nil)
    }

    static func review(update: Bool) -> SkillReview {
        var s = skill("web-design-guidelines", "Review UI code against web interface guidelines.", state: update ? .enabled : .pendingReview,
                      update: update, flags: [SkillFlag(kind: .script, path: "scripts/setup.sh", note: "runs a shell script")])
        s.reviewedHash = update ? s.hash : nil
        let flag = SkillFlag(kind: .script, path: "scripts/setup.sh", note: "runs a shell script")
        return SkillReview(
            skill: s,
            files: [SkillReviewFile(path: "SKILL.md", size: 4_210, flag: nil),
                    SkillReviewFile(path: "references/rules.md", size: 18_900, flag: nil),
                    SkillReviewFile(path: "scripts/setup.sh", size: 612, flag: flag)],
            flags: [flag],
            skillMd: """
            ---
            name: web-design-guidelines
            description: Review UI code against web interface guidelines.
            ---

            # Web design guidelines

            Read the files the user names, check them against references/rules.md and report findings as file:line.
            Run scripts/setup.sh once to fetch the rule set.
            """,
            diffFrom: update ? SkillDiffFrom(ref: sha, hash: s.hash, changed: [
                SkillChange(path: "SKILL.md", status: .modified), SkillChange(path: "scripts/setup.sh", status: .added),
                SkillChange(path: "references/old.md", status: .removed)]) : nil)
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        store.skillsOverview = overview
        let detail = CatalogDetail(id: "vercel-labs/agent-skills/web-design-guidelines", source: "vercel-labs/agent-skills",
                                   skillId: "web-design-guidelines", name: "web-design-guidelines", installs: 48200,
                                   stars: 12400, firstSeen: "Jan 2026", audits: audits)
        render(SkillsSettingsView(tab: .installed, snapshot: true).environment(store), to: url.appendingPathComponent("skills-installed.png"))
        let browse = SkillBrowseView(query: "design", result: catalog, open: "vercel-labs/agent-skills/web-design-guidelines",
                                     details: [detail.id: detail])
        render(SkillsSettingsView(tab: .browse, snapshot: true, browse: browse).environment(store), to: url.appendingPathComponent("skills-browse.png"))
        render(SkillsSettingsView(tab: .folders, snapshot: true).environment(store), to: url.appendingPathComponent("skills-folders.png"))
        render(SkillReviewSheet(review: review(update: false), detail: detail, update: false).environment(store),
               to: url.appendingPathComponent("skills-review.png"))
        render(SkillReviewSheet(review: review(update: true), detail: detail, update: true).environment(store),
               to: url.appendingPathComponent("skills-update-review.png"))
        exit(0)
    }

    private static func render<V: View>(_ view: V, to file: URL) {
        let root = view.background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: .darkAqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
    }
}
