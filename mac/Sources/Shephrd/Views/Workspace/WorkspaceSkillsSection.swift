import AppKit
import SwiftUI

/// "Skills · <workspace>": the Workspace's own project skills next to the user skills it sees (docs/API.md "Skills").
///
/// - **Project skills (from this repo, read-only)**: found in the primary checkout (D8). Each shows its folders and git
///   state, the harnesses that read it, and "untracked: not in cloud boxes" when a copy is untracked or ignored. Nothing
///   here edits the repo. "Use at user level…" imports it into the registry (→ the Review sheet); "Copy to another
///   Workspace…" opens `SkillCopySheet`.
/// - **User skills**: the enabled registry skills with a "hide here" switch: `policy.skills.deny` through the existing
///   `PUT /workspaces/:id/capabilities`. Hidden, not blocked: the skill stays installed and the agents' own config rules.
/// - A collision row when a project skill has a user skill's name; Rescan bypasses the server's cache.
/// - Import and copy are the Mac on localhost only (D3); a remote device or a read-only render sees them hidden.
struct WorkspaceSkillsSection: View {
    @Environment(AppStore.self) private var store
    @State private var workspaceId: String?
    @State private var skills: WorkspaceSkills?
    @State private var review: InstalledSkill?
    @State private var copying: SkillCopySheet.Source?
    @State private var busy = false
    @State private var error: String?
    private let workspaces: [SkillWorkspaceChoice]
    private let snapshot: Bool
    private var api: APIClient { store.api }

    init(workspaces: [SkillWorkspaceChoice], selected: String?) {
        self.workspaces = workspaces
        snapshot = false
        _workspaceId = State(initialValue: selected ?? workspaces.first?.id)
    }

    /// `--render-workspace-skills`: everything passed in, since `.task` doesn't run off screen.
    init(workspaces: [SkillWorkspaceChoice], selected: String, skills: WorkspaceSkills, error: String? = nil) {
        self.workspaces = workspaces
        snapshot = true
        _workspaceId = State(initialValue: selected)
        _skills = State(initialValue: skills)
        _error = State(initialValue: error)
    }

    private var canWrite: Bool { SkillsLogic.canWrite(remote: api.isRemote) }
    private var name: String { workspaces.first { $0.id == workspaceId }?.name ?? workspaceId ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Picker("Workspace", selection: $workspaceId) {
                    ForEach(workspaces) { w in Text(w.name).tag(Optional(w.id)) }
                }
                .frame(maxWidth: 320)
                Spacer()
                if canWrite {
                    Button { Task { await load(rescan: true) } } label: { Label("Rescan", systemImage: "arrow.clockwise") }
                        .disabled(busy || workspaceId == nil)
                        .help("Read the project's skill folders again")
                }
            }
            Text("Skills · \(name)").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)

            if let s = skills {
                ForEach(WorkspaceSkillsDigest.collisionNames(s), id: \.self) { n in
                    Label(WorkspaceSkillsDigest.collisionLine(n), systemImage: "exclamationmark.triangle")
                        .font(Theme.text(.callout)).foregroundStyle(Theme.warning)
                        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                        // Aqua: the warning stays small (icon and words); the banner is a hairline card.
                        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
                        .motionTransition(Motion.item)
                }
                projectSection(s)
                userSection(s)
            } else if workspaceId == nil {
                Text("No Workspaces open.").foregroundStyle(.secondary)
            } else if error == nil {
                ProgressView().controlSize(.small)
            }

            if let error {
                Text(error).foregroundStyle(Theme.destructive).font(Theme.text(.caption)).textSelection(.enabled)
                    .motionTransition(Motion.item)
            }
        }
        // Loading → loaded, a rescan's new rows, an error appearing.
        .motion(Motion.standard, value: skills == nil)
        .motion(Motion.standard, value: error)
        .motion(Motion.standard, value: workspaceId)
        .task(id: workspaceId) { if !snapshot { await load(rescan: false) } }
        .sheet(item: $review) { skill in
            SkillReviewSheet(skill: skill, update: false) { review = nil }.environment(store)
        }
        .sheet(item: $copying) { src in
            SkillCopySheet(source: src, workspaces: workspaces) { copying = nil }.environment(store)
        }
    }

    // MARK: Project skills

    @ViewBuilder private func projectSection(_ s: WorkspaceSkills) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Project skills (from this repo, read-only)").font(Theme.text(.subheadline, .semibold))
            if s.project.isEmpty {
                Text("This repo has no skills in .claude/skills, .agents/skills or the other harness folders.").foregroundStyle(.secondary).font(Theme.text(.callout))
            } else {
                VStack(spacing: 0) {
                    let list = WorkspaceSkillsDigest.sortedProject(s.project)
                    ForEach(list) { p in
                        projectRow(p)
                        if p.id != list.last?.id { Divider() }
                    }
                }
                // Aqua: a hairline card (radius 18), no fill.
                .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
            }
        }
    }

    private func projectRow(_ p: ProjectSkill) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(p.name).font(Theme.text(.body, .medium)).lineLimit(1)
                if !p.description.isEmpty { Text(p.description).font(Theme.text(.caption)).foregroundStyle(.secondary).lineLimit(2) }
                Text(verbatim: WorkspaceSkillsDigest.dirsLine(p)).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                    .lineLimit(2)
                HStack(spacing: 4) {
                    Text("Read by").font(Theme.text(.caption2)).foregroundStyle(.secondary)
                    ForEach(WorkspaceSkillsDigest.harnesses(p), id: \.self) { h in
                        Text(WorkspaceSkillsDigest.harnessLabel(h)).font(Theme.text(.caption2, .medium))
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(Color.primary.opacity(0.1), in: Capsule())
                    }
                }
                if let w = WorkspaceSkillsDigest.warning(p) {
                    Label(w, systemImage: "exclamationmark.triangle").font(Theme.text(.caption)).foregroundStyle(Theme.warning)
                }
                if p.collidesWithUser {
                    Label("Same name as a user skill", systemImage: "arrow.triangle.merge").font(Theme.text(.caption)).foregroundStyle(Theme.warning)
                }
                ForEach(Array(p.flags.enumerated()), id: \.offset) { _, f in
                    Label(f.note, systemImage: "flag").font(Theme.text(.caption)).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if canWrite, let id = workspaceId {
                Menu {
                    Button("Use at user level…") { Task { await use(p, in: id) } }
                    Button("Copy to another Workspace…") {
                        copying = SkillCopySheet.Source(name: p.name, description: p.description, from: .project(workspaceId: id, name: p.name),
                                                        label: "Project skill in \(name)", workspaceId: id)
                    }
                } label: { Text("Use or copy") }
                .menuStyle(.borderlessButton).fixedSize()
                .disabled(busy)
            }
        }
        .padding(10)
    }

    // MARK: User skills

    @ViewBuilder private func userSection(_ s: WorkspaceSkills) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("User skills").font(Theme.text(.subheadline, .semibold))
            if s.user.isEmpty {
                Text("No enabled user skills. Add some in Settings → Skills → Installed.").foregroundStyle(.secondary).font(Theme.text(.callout))
            } else {
                VStack(spacing: 0) {
                    let list = WorkspaceSkillsDigest.sortedUser(s.user)
                    ForEach(list) { u in
                        HStack {
                            Text(u.name).foregroundStyle(u.hidden ? .secondary : .primary).lineLimit(1)
                            Spacer()
                            Toggle("hide here", isOn: Binding(get: { u.hidden }, set: { v in Task { await hide(u, v) } }))
                                .toggleStyle(.checkbox).font(Theme.text(.caption))
                                .disabled(busy || APIClient.readOnly)
                                .help("Hidden from this Workspace's agents; the skill stays installed")
                        }
                        .padding(10)
                        if u.id != list.last?.id { Divider() }
                    }
                }
                // Aqua: a hairline card (radius 18), no fill.
                .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
            }
        }
    }

    // MARK: Actions

    private func load(rescan: Bool) async {
        guard let id = workspaceId else { return }
        busy = true
        defer { busy = false }
        do {
            skills = rescan ? try await api.rescanWorkspaceSkills(workspaceId: id) : try await api.workspaceSkills(workspaceId: id)
            error = nil
        } catch {
            skills = nil
            self.error = SkillsLogic.message(for: error)
        }
    }

    private func use(_ p: ProjectSkill, in id: String) async {
        busy = true
        defer { busy = false }
        do {
            let imported = try await api.importWorkspaceSkill(workspaceId: id, name: p.name)
            store.applySkill(imported)
            review = imported
            error = nil
        } catch {
            self.error = SkillsLogic.message(for: error)
        }
    }

    /// One `PUT` of the whole policy, read fresh first so another change isn't overwritten.
    private func hide(_ u: WorkspaceUserSkill, _ hidden: Bool) async {
        guard let id = workspaceId else { return }
        busy = true
        defer { busy = false }
        do {
            let caps = try await api.workspaceCapabilities(workspaceId: id)
            let next = WorkspaceSkillsDigest.policy(caps.policy, setting: u.name, hidden: hidden)
            _ = try await api.setWorkspaceCapabilityPolicy(workspaceId: id, policy: next)
            skills = try await api.workspaceSkills(workspaceId: id)
            error = nil
        } catch {
            self.error = SkillsLogic.message(for: error)
        }
    }
}

extension SkillCopySheet.Source: Identifiable {
    var id: String { name + "#" + (workspaceId ?? "user") }
}
