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
            VStack(alignment: .leading, spacing: 16) {
                header
                if let r = result, !SkillCopyLogic.failed(r) { resultView(r) } else { form }
                if let error {
                    Text(error).foregroundStyle(.red).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(20)
            Divider()
            footer
        }
        .frame(width: 520)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("Copy \(source.name) to another Workspace").font(.title3.weight(.semibold))
            Text(source.label).font(.caption).foregroundStyle(.secondary)
            if !source.description.isEmpty {
                Text(source.description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
        }
    }

    @ViewBuilder private var form: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("To").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            if targets.isEmpty {
                Text("There is no other Workspace to copy to.").foregroundStyle(.secondary)
            } else {
                Picker("Target Workspace", selection: $target) {
                    ForEach(targets) { w in Text(w.name).tag(Optional(w.id)) }
                }
                .labelsHidden().frame(maxWidth: 320)
            }
        }
        VStack(alignment: .leading, spacing: 6) {
            Text("Folders").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(SkillCopyLogic.dirChoices, id: \.self) { d in
                Toggle(isOn: Binding(get: { dirs.contains(d) }, set: { on in if on { dirs.insert(d) } else { dirs.remove(d) } })) {
                    HStack(spacing: 6) {
                        Text(d.rawValue).font(.system(.body, design: .monospaced))
                        Text(d == .claude ? "Claude Code" : "Codex, Devin, OpenCode").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .toggleStyle(.checkbox)
            }
        }
        VStack(alignment: .leading, spacing: 6) {
            Text("How").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Picker("How", selection: $mode) {
                Text(SkillCopyLogic.modeTitle(.pr)).tag(SkillCopyMode.pr)
                Text(SkillCopyLogic.modeTitle(.local)).tag(SkillCopyMode.local)
            }
            .pickerStyle(.radioGroup).labelsHidden()
            Text(mode == .pr
                 ? "Writes a branch on the target repo and opens a pull request. Nothing lands on its main branch until you merge it."
                 : "Writes the files into the target's checkout and hides them from git. Cloud boxes clone the repo, so they won't have it.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        VStack(alignment: .leading, spacing: 4) {
            Text("Files to write").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(SkillCopyLogic.destinations(name: source.name, dirs: dirs), id: \.self) { path in
                Text(verbatim: path).font(.system(.caption, design: .monospaced))
            }
            if !source.files.isEmpty {
                Text(verbatim: source.files.prefix(8).joined(separator: "  ") + (source.files.count > 8 ? "  … \(source.files.count - 8) more" : ""))
                    .font(.system(.caption2, design: .monospaced)).foregroundStyle(.secondary).lineLimit(3)
            }
            Text("Copied as it is. Skill files are code an agent runs: the target's reviewers see every file in the PR.")
                .font(.caption2).foregroundStyle(.secondary)
        }
    }

    private func resultView(_ r: SkillCopyResult) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(SkillCopyLogic.resultLine(r), systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            if let url = r.prUrl.flatMap(URL.init(string:)), url.scheme == "https" {
                Link(r.prUrl ?? "", destination: url).font(.callout).lineLimit(1).truncationMode(.middle)
            }
            ForEach(r.files.prefix(12), id: \.self) { f in
                Text(verbatim: f).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
            }
            if r.files.count > 12 { Text("… \(r.files.count - 12) more").font(.caption).foregroundStyle(.secondary) }
        }
    }

    private var footer: some View {
        HStack {
            if working { ProgressView().controlSize(.small) }
            Spacer()
            Button(finished ? "Done" : "Cancel") { done() }.keyboardShortcut(.cancelAction)
            if !finished && canWrite {
                Button(SkillCopyLogic.buttonTitle(mode)) { Task { await copy() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!SkillCopyLogic.canSubmit(target: target, dirs: dirs, writes: canWrite, busy: working))
            }
        }
        .padding(14)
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
