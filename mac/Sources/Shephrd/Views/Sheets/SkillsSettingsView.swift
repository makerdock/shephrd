import AppKit
import SwiftUI

/// Settings → Skills: the user-level skills Shephrd keeps for every harness (docs/API.md "Skills"). Next to Agent tools,
/// which keeps the MCP servers and per-Workspace hiding.
///
/// - Installed: name, `owner/repo @ sha`, state (Enabled / Needs review / Disabled), the "☁︎ boxes" toggle, an update
///   badge, and a ⋯ menu (Disable, Remove, View on GitHub). Needs-review skills and updates open the Review sheet.
/// - Browse skills.sh: search and "Import from owner/repo" (`SkillBrowseView`); Import always ends in the Review sheet.
/// - Harness folders: where each harness reads user and project skills (`SkillsOverview.harnessRoots`).
/// - Import, enable, update and the cloud toggle are the Mac on localhost only (D3): a remote device, or a read-only
///   render (`APIClient.readOnly`), sees them hidden. Disable and Remove stay for a remote `full` device.
struct SkillsSettingsView: View {
    enum Tab: String, CaseIterable, Identifiable {
        case installed = "Installed", workspace = "This Workspace", browse = "Browse skills.sh", folders = "Harness folders"
        var id: String { rawValue }
    }

    @Environment(AppStore.self) private var store
    @State private var tab: Tab
    @State private var target: ReviewTarget?
    @State private var removing: InstalledSkill?
    @State private var copying: SkillCopySheet.Source?
    @State private var busy: Set<String> = []
    @State private var error: String?
    /// Off-screen renders pass everything in (`--render-skills`), since `.task` doesn't run there.
    private let snapshot: Bool
    private let browse: SkillBrowseView?
    private let workspaceSection: WorkspaceSkillsSection?
    private var api: APIClient { store.api }

    init(tab: Tab = .installed, snapshot: Bool = false, browse: SkillBrowseView? = nil, workspaceSection: WorkspaceSkillsSection? = nil) {
        _tab = State(initialValue: tab)
        self.snapshot = snapshot
        self.browse = browse
        self.workspaceSection = workspaceSection
    }

    struct ReviewTarget: Identifiable {
        var skill: InstalledSkill
        var update: Bool
        var id: String { skill.id + (update ? "#update" : "") }
    }

    private var remote: Bool { api.isRemote }
    private var canWrite: Bool { SkillsLogic.canWrite(remote: remote) }
    private var workspaceChoices: [SkillWorkspaceChoice] { store.workspaces.map { SkillWorkspaceChoice(id: $0.id, name: $0.displayName) } }

    var body: some View {
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: SettingsMetrics.paneWidth)
        .frame(minHeight: 360)
        .task { if !snapshot { await store.loadSkills() } }
        .sheet(item: $target) { t in
            SkillReviewSheet(skill: t.skill, update: t.update) { target = nil }
                .environment(store)
        }
        .sheet(item: $copying) { src in
            SkillCopySheet(source: src, workspaces: workspaceChoices) { copying = nil }
                .environment(store)
        }
        .confirmationDialog("Remove this skill?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            presenting: removing) { s in
            Button("Remove \(s.name)", role: .destructive) { Task { await remove(s) } }
        } message: { s in
            Text("\(s.name) leaves every harness folder and cloud box. Its stored files are deleted when nothing else uses them.")
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 16) {
            Picker("", selection: $tab) {
                ForEach(Tab.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()

            Text("Skills you import are code your agents run with their permissions bypassed. Every skill is reviewed at its pinned commit before it is enabled; Shephrd never enables or updates one on its own.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)

            switch tab {
            case .installed: installed
            case .workspace:
                if let workspaceSection { workspaceSection } else {
                    WorkspaceSkillsSection(workspaces: workspaceChoices, selected: store.selectedWorkspaceId)
                }
            case .browse:
                if let browse { browse } else { SkillBrowseView { skill in target = ReviewTarget(skill: skill, update: false) } }
            case .folders: folders
            }

            if let error {
                Text(error).foregroundStyle(.red).font(.caption).textSelection(.enabled)
            }
        }
        .padding(20)
    }

    // MARK: Installed

    @ViewBuilder private var installed: some View {
        if let o = store.skillsOverview {
            let skills = SkillsLogic.sorted(o.installed)
            if skills.isEmpty {
                Text("No skills yet. Browse skills.sh, or paste an owner/repo to import one.").foregroundStyle(.secondary)
            } else {
                VStack(spacing: 0) {
                    ForEach(skills) { s in
                        row(s)
                        if s.id != skills.last?.id { Divider() }
                    }
                }
                .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
            }
        } else {
            ProgressView().controlSize(.small)
        }
    }

    private func row(_ s: InstalledSkill) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(s.name).font(.body.weight(.medium)).lineLimit(1)
                    stateBadge(s.state)
                    if s.update != nil {
                        Text("Update").font(.caption2.weight(.semibold)).padding(.horizontal, 6).padding(.vertical, 1)
                            .background(Color.blue.opacity(0.18), in: Capsule()).foregroundStyle(.blue)
                    }
                }
                Text(SkillsLogic.sourceLine(s.source)).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                if !s.description.isEmpty {
                    Text(s.description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                if let c = s.collision {
                    Label(c, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange).lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            if canWrite && s.state == .pendingReview {
                Button("Review") { target = ReviewTarget(skill: s, update: false) }.controlSize(.small)
            } else if canWrite && s.update != nil && s.source.kind != .builtin {
                Button("Review update") { target = ReviewTarget(skill: s, update: true) }.controlSize(.small)
            }
            if s.state == .enabled && s.source.kind != .builtin {
                Toggle("☁︎ boxes", isOn: Binding(get: { s.cloud }, set: { v in Task { await setCloud(s, v) } }))
                    .toggleStyle(.checkbox).font(.caption)
                    .disabled(!canWrite || busy.contains(s.id))
                    .help("Also install this skill into every cloud box")
            }
            menu(s)
        }
        .padding(10)
    }

    private func stateBadge(_ state: SkillState) -> some View {
        let color: Color = state == .enabled ? .green : (state == .pendingReview ? .orange : .secondary)
        return Text(SkillsLogic.stateLabel(state)).font(.caption2.weight(.semibold))
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(color.opacity(0.18), in: Capsule()).foregroundStyle(color)
    }

    @ViewBuilder private func menu(_ s: InstalledSkill) -> some View {
        let builtin = s.source.kind == .builtin
        Menu {
            if s.state == .enabled && !builtin && canWrite {
                Button("Copy to Workspace…") {
                    copying = SkillCopySheet.Source(name: s.name, description: s.description, from: .user(id: s.id),
                                                    label: "\(SkillsLogic.sourceLine(s.source)) · your skill", workspaceId: nil)
                }
            }
            if s.state == .enabled && !builtin && SkillsLogic.canDisableOrRemove() {
                Button("Disable") { Task { await disable(s) } }
            }
            if let url = SkillsLogic.githubURL(s.source) {
                Button("View on GitHub") { NSWorkspace.shared.open(url) }
            }
            if !builtin && canWrite && s.source.repo != nil {
                Button("Check for updates") { Task { await check(s) } }
            }
            if !builtin && SkillsLogic.canDisableOrRemove() {
                Divider()
                Button("Remove…", role: .destructive) { removing = s }
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .disabled(busy.contains(s.id))
    }

    // MARK: Harness folders

    private static let order: [CapabilityHarness] = [.claude, .codex, .devin]

    @ViewBuilder private var folders: some View {
        if let o = store.skillsOverview {
            VStack(alignment: .leading, spacing: 14) {
                Text("Enabled skills are linked into the user folders below, so each harness finds them. A project's own skills sit in its project folders (Workspace → Skills).")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                ForEach(Self.order, id: \.self) { h in
                    if let r = o.harnessRoots.present.first(where: { $0.harness == h })?.value {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(h.rawValue.capitalized).font(.headline)
                            pathList("User", r.user)
                            pathList("Project", r.project)
                        }
                    }
                }
            }
        } else {
            ProgressView().controlSize(.small)
        }
    }

    private func pathList(_ title: String, _ paths: [String]) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(.caption).foregroundStyle(.secondary).frame(width: 52, alignment: .leading)
            Text(verbatim: paths.joined(separator: "   ")).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
        }
    }

    // MARK: Actions

    private func run(_ s: InstalledSkill, _ work: () async throws -> Void) async {
        busy.insert(s.id)
        defer { busy.remove(s.id) }
        do { try await work(); error = nil } catch { self.error = SkillsLogic.message(for: error) }
    }

    private func setCloud(_ s: InstalledSkill, _ cloud: Bool) async {
        await run(s) { store.applySkill(try await api.setSkillCloud(s, cloud: cloud)) }
    }

    private func disable(_ s: InstalledSkill) async {
        await run(s) { store.applySkill(try await api.disableSkill(id: s.id)) }
    }

    private func check(_ s: InstalledSkill) async {
        await run(s) { store.applySkill(try await api.checkSkillUpdate(id: s.id)) }
    }

    private func remove(_ s: InstalledSkill) async {
        await run(s) { store.skillsOverview = try await api.removeSkill(id: s.id) }
    }
}
