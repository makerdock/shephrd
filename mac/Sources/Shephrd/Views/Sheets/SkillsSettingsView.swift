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
        // Aqua redesign: a `SettingsPage`; the status sentence counts what is installed and what waits on your review.
        SettingsPage(status: statusLine) { content }
        .environment(\.renderingSnapshot, snapshot)
        // The tab's page swapping, the list loading in, a row changing state (pending → enabled, a save landing).
        .motion(Motion.page, value: tab)
        .motion(value: store.skillsOverview == nil)
        .motion(value: store.skillsOverview?.installed.map { $0.id + $0.state.rawValue + ($0.update == nil ? "" : "u") })
        .motion(Motion.quick, value: busy)
        .motion(value: error)
        .task { if !snapshot { await store.loadSkills() } }
        .onChange(of: needsReview.count, initial: true) { _, n in SettingsBadges.shared.set(.skills, n) }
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

    /// Whether a skill waits on your review here: imported and not yet reviewed, or an update to approve.
    private func waits(_ s: InstalledSkill) -> Bool {
        canWrite && (s.state == .pendingReview || (s.update != nil && s.source.kind != .builtin))
    }

    private var needsReview: [InstalledSkill] { SkillsLogic.sorted(store.skillsOverview?.installed ?? []).filter(waits) }

    private var statusLine: Text {
        guard let o = store.skillsOverview else { return SettingsStatusText.make("", "Reading your skills…") }
        let n = needsReview.count
        let updates = needsReview.filter { $0.state != .pendingReview }.count
        let needs = n == 0 ? nil : updates == n ? "\(n) update\(n == 1 ? " needs" : "s need") your review." : "\(n) need\(n == 1 ? "s" : "") your review."
        return SettingsStatusText.make("\(o.installed.count) installed.", "", needs: needs)
    }

    @ViewBuilder private var content: some View {
            VStack(alignment: .leading, spacing: 12) {
                SettingsSegmented("Skills", selection: $tab, options: Tab.allCases.map { ($0, $0.rawValue) })
                Text("Skills you import are code your agents run with their permissions bypassed. Every skill is reviewed at its pinned commit before it is enabled; Shephrd never enables or updates one on its own.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, -12)

            Group {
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
            }
            .id(tab)
            .motionTransition(Motion.pageSwap)

            if let error { SettingsNotice(text: error) }
    }

    // MARK: Installed

    @ViewBuilder private var installed: some View {
        if let o = store.skillsOverview {
            let skills = SkillsLogic.sorted(o.installed)
            if skills.isEmpty {
                SettingsSection(title: "Installed", detail: "0") {
                    SettingsRow(dot: .off, title: "No skills yet", subtitle: "Browse skills.sh, or paste an owner/repo to import one.", tone: Theme.text)
                }
            } else {
                let waiting = skills.filter(waits), rest = skills.filter { !waits($0) }
                if !waiting.isEmpty {
                    SettingsSection(title: "Needs review", detail: "\(waiting.count)") {
                        ForEach(waiting) { s in row(s).motionTransition(Motion.item) }
                    }
                    .motionTransition(Motion.item)
                }
                if !rest.isEmpty {
                    SettingsSection(title: "Installed", detail: "\(rest.count)") {
                        ForEach(rest) { s in row(s).motionTransition(Motion.item) }
                    }
                }
            }
        } else {
            SettingsSection(title: "Installed") { SettingsSkeleton(rows: 4) }
        }
    }

    private func row(_ s: InstalledSkill) -> some View {
        SettingsRowFrame {
        HStack(alignment: .center, spacing: 14) {
            SettingsDot(kind: waits(s) ? .need : s.state == .enabled ? .ok : .off)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(s.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
                    stateBadge(s.state)
                    if s.update != nil { SettingsTag(text: "Update", kind: canWrite && s.source.kind != .builtin ? .need : .plain) }
                }
                Text(SkillsLogic.sourceLine(s.source)).font(Theme.mono(11.5)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                if !s.description.isEmpty {
                    Text(s.description).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
                }
                if let c = s.collision {
                    Text(c).font(Theme.font(12)).foregroundStyle(Theme.warning).lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            HStack(spacing: 6) {
            // A skill waiting on your review: the aqua button.
            if canWrite && s.state == .pendingReview {
                Button("Review…") { target = ReviewTarget(skill: s, update: false) }.buttonStyle(.settingsNeed)
            } else if canWrite && s.update != nil && s.source.kind != .builtin {
                Button("Review update…") { target = ReviewTarget(skill: s, update: true) }.buttonStyle(.settingsNeed)
            }
            if s.state == .enabled && s.source.kind != .builtin {
                Toggle(isOn: Binding(get: { s.cloud }, set: { v in Task { await setCloud(s, v) } })) {
                    Text("On boxes").font(Theme.font(12)).foregroundStyle(Theme.text)
                }
                    .toggleStyle(SettingsSwitchStyle(label: true))
                    .disabled(!canWrite || busy.contains(s.id))
                    .help("Also install this skill into every cloud box")
            }
            menu(s)
            }
            .fixedSize()
        }
        }
    }

    /// Aqua redesign: Enabled is the unmarked state (the ink dot says it); only the other states get a tag.
    @ViewBuilder private func stateBadge(_ state: SkillState) -> some View {
        if state != .enabled {
            SettingsTag(text: SkillsLogic.stateLabel(state), tone: state == .pendingReview ? Theme.warning : Theme.text)
        }
    }

    @ViewBuilder private func menu(_ s: InstalledSkill) -> some View {
        let builtin = s.source.kind == .builtin
        SettingsMoreMenu(label: "More for \(s.name)") {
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
        }
        .disabled(busy.contains(s.id))
    }

    // MARK: Harness folders

    private static let order: [CapabilityHarness] = [.claude, .codex, .devin]

    @ViewBuilder private var folders: some View {
        if let o = store.skillsOverview {
            VStack(alignment: .leading, spacing: SettingsMetrics.sectionGap) {
                Text("Enabled skills are linked into the user folders below, so each harness finds them. A project's own skills sit in its project folders (Workspace → Skills).")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                    .padding(.bottom, -14)
                ForEach(Self.order, id: \.self) { h in
                    if let r = o.harnessRoots.present.first(where: { $0.harness == h })?.value {
                        SettingsSection(title: TabAgentKind.displayName(h.rawValue)) {
                            pathList("User", r.user)
                            pathList("Project", r.project)
                        }
                    }
                }
            }
        } else {
            SettingsSection(title: "Harness folders") { SettingsSkeleton(rows: 3) }
        }
    }

    private func pathList(_ title: String, _ paths: [String]) -> some View {
        SettingsRowFrame(minHeight: 44) {
            HStack(alignment: .firstTextBaseline, spacing: 14) {
                Text(title).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong).frame(width: 64, alignment: .leading)
                Text(verbatim: paths.joined(separator: "   ")).font(Theme.mono(12)).foregroundStyle(Theme.text).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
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
