import AppKit
import SwiftUI

/// Copy a skill into another Workspace (docs/API.md `POST /api/skills/copy`). The source is a Workspace's project skill or
/// an installed user skill; the target picker leaves the source Workspace out. Folders: `.claude/skills` on by default,
/// `.agents/skills` optional. **Open a PR** (default) writes a branch on the target repo and opens a PR; **Local only**
/// writes untracked files that cloud boxes never get. The button ("Open PR" or "Copy") is the only thing that pushes or
/// opens a PR. A failure shows the server's own words (name already exists, no GitHub origin). Copy is the Mac on localhost
/// only (D3): a remote device or a read-only render sees no button.
struct SkillCopySheet: View {
    struct Source: Hashable {
        var name: String
        var description: String
        var from: SkillCopyFrom
        /// "From frontend (project skill)" or "Your skill".
        var label: String
        /// The Workspace the skill sits in, left out of the target picker.
        var workspaceId: String?
        /// The files the skill has, when known (a user skill's review); a project skill's are named by the result.
        var files: [String] = []
    }

    @Environment(AppStore.self) private var store
    @State private var target: String?
    @State private var dirs: Set<ProjectSkillDir> = SkillCopyLogic.defaultDirs
    @State private var mode: SkillCopyMode = .pr
    @State private var working = false
    @State private var result: SkillCopyResult?
    @State private var error: String?
    private let source: Source
    private let workspaces: [SkillWorkspaceChoice]
    private let done: () -> Void
    private let snapshot: Bool
    private var api: APIClient { store.api }

    init(source: Source, workspaces: [SkillWorkspaceChoice], done: @escaping () -> Void) {
        self.source = source
        self.workspaces = workspaces
        self.done = done
        snapshot = false
        _target = State(initialValue: SkillCopyLogic.targets(workspaces, excluding: source.workspaceId).first?.id)
    }

    /// `--render-workspace-skills`: the sheet in a given state (`.task` doesn't run off screen).
    init(source: Source, workspaces: [SkillWorkspaceChoice], target: String?, dirs: Set<ProjectSkillDir>, mode: SkillCopyMode,
         result: SkillCopyResult? = nil, error: String? = nil) {
        self.source = source
        self.workspaces = workspaces
        done = {}
        snapshot = true
        _target = State(initialValue: target)
        _dirs = State(initialValue: dirs)
        _mode = State(initialValue: mode)
        _result = State(initialValue: result)
        _error = State(initialValue: error)
    }

    private var canWrite: Bool { SkillsLogic.canWrite(remote: api.isRemote) }
    private var targets: [SkillWorkspaceChoice] { SkillCopyLogic.targets(workspaces, excluding: source.workspaceId) }
    private var finished: Bool { result.map { !SkillCopyLogic.failed($0) } ?? false }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 18) {
                header
                // The sheet's two steps: the form, then what was written.
                if let r = result, !SkillCopyLogic.failed(r) { resultView(r).motionTransition(Motion.pageSwap) } else { form.motionTransition(Motion.pageSwap) }
                if let error { SettingsNotice(text: error) }
            }
            .padding(24)
            Rectangle().fill(Theme.line).frame(height: 1)
            footer
        }
        .frame(width: 520)
        .motion(Motion.page, value: finished)
        .motion(value: mode)
        .motion(value: dirs)
        .motion(Motion.quick, value: working)
        .motion(value: error)
        .settingsSheet()
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            SheetHeading(title: "Copy \(source.name) to another Workspace", subtitle: source.label)
            if !source.description.isEmpty {
                Text(source.description).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
            }
        }
    }

    @ViewBuilder private var form: some View {
        VStack(alignment: .leading, spacing: 6) {
            label("To")
            if targets.isEmpty {
                Text("There is no other Workspace to copy to.").font(Theme.font(13)).foregroundStyle(Theme.text)
            } else {
                SettingsMenuPicker("Target Workspace", selection: $target, options: targets.map { (Optional($0.id), $0.name) })
            }
        }
        VStack(alignment: .leading, spacing: 6) {
            label("Folders")
            ForEach(SkillCopyLogic.dirChoices, id: \.self) { d in
                Toggle(isOn: Binding(get: { dirs.contains(d) }, set: { on in if on { dirs.insert(d) } else { dirs.remove(d) } })) {
                    HStack(spacing: 6) {
                        Text(d.rawValue).font(Theme.mono(13)).foregroundStyle(Theme.textStrong)
                        Text(d == .claude ? "Claude Code" : "Codex, Devin, OpenCode").font(Theme.font(12)).foregroundStyle(Theme.text)
                    }
                }
                .toggleStyle(.settingsCheckbox)
            }
        }
        VStack(alignment: .leading, spacing: 6) {
            label("How")
            SettingsSegmented("How", selection: $mode, options: [(SkillCopyMode.pr, SkillCopyLogic.modeTitle(.pr)), (.local, SkillCopyLogic.modeTitle(.local))])
            Text(mode == .pr
                 ? "Writes a branch on the target repo and opens a pull request. Nothing lands on its main branch until you merge it."
                 : "Writes the files into the target's checkout and hides them from git. Cloud boxes clone the repo, so they won't have it.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                .contentTransition(.opacity)
        }
        VStack(alignment: .leading, spacing: 4) {
            label("Files to write")
            ForEach(SkillCopyLogic.destinations(name: source.name, dirs: dirs), id: \.self) { path in
                Text(verbatim: path).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).motionTransition(Motion.item)
            }
            if !source.files.isEmpty {
                Text(verbatim: source.files.prefix(8).joined(separator: "  ") + (source.files.count > 8 ? "  … \(source.files.count - 8) more" : ""))
                    .font(Theme.mono(11)).foregroundStyle(Theme.text).lineLimit(3)
            }
            Text("Copied as it is. Skill files are code an agent runs: the target's reviewers see every file in the PR.")
                .font(Theme.font(11.5)).foregroundStyle(Theme.text)
        }
    }

    /// A form group's label.
    private func label(_ text: String) -> some View {
        Text(text).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
    }

    private func resultView(_ r: SkillCopyResult) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill").font(.system(size: 13)).foregroundStyle(Theme.ok)
                Text(SkillCopyLogic.resultLine(r)).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            }
            if let url = r.prUrl.flatMap(URL.init(string:)), url.scheme == "https" {
                Link(r.prUrl ?? "", destination: url).font(Theme.font(13)).tint(Theme.accent).lineLimit(1).truncationMode(.middle)
            }
            ForEach(r.files.prefix(12), id: \.self) { f in
                Text(verbatim: f).font(Theme.mono(12)).foregroundStyle(Theme.text)
            }
            if r.files.count > 12 { Text("… \(r.files.count - 12) more").font(Theme.font(12)).foregroundStyle(Theme.text) }
        }
    }

    private var footer: some View {
        HStack(spacing: 6) {
            if working { ProgressView().controlSize(.small).transition(.opacity) }
            Spacer()
            Button(finished ? "Done" : "Cancel") { done() }.keyboardShortcut(.cancelAction)
            if !finished && canWrite {
                Button(SkillCopyLogic.buttonTitle(mode)) { Task { await copy() } }
                    .buttonStyle(.settingsPrimary)
                    .keyboardShortcut(.defaultAction)
                    .disabled(!SkillCopyLogic.canSubmit(target: target, dirs: dirs, writes: canWrite, busy: working))
            }
        }
        .padding(.horizontal, 24).padding(.vertical, 16)
    }

    private func copy() async {
        guard let target else { return }
        working = true
        defer { working = false }
        do {
            let r = try await api.copySkill(SkillCopyLogic.request(from: source.from, target: target, dirs: dirs, mode: mode))
            if SkillCopyLogic.failed(r) { error = SkillCopyLogic.resultLine(r); result = nil } else { error = nil; result = r }
        } catch {
            self.error = SkillsLogic.message(for: error)
        }
    }
}
