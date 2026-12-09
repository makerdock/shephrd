import SwiftUI

/// The Workspace agent's playbook (`GET/PUT /playbook`, `POST /playbook/undo`): Global | This workspace, a markdown
/// editor with Save / Revert, "What the agent sees" (the effective text), Recent changes with Undo, and Reset to default.
/// Opened from the Workspace header, ⇧⌘P, or `--playbook [workspace]`. Named `PlaybookSheet` because `PlaybookView` is
/// the wire type.
struct PlaybookSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var scope: PlaybookScope = .global
    /// Local edits per scope; nil means "showing the server's text".
    @State private var drafts: [PlaybookScope: String] = [:]
    /// "Create override" pressed on a Workspace without one: show an empty editor.
    @State private var creatingOverride = false
    @State private var showEffective = false
    @State private var confirmReset = false
    @State private var busy = false
    @State private var notice: Notice?
    @State private var loadError: String?
    @State private var undoing: String?

    private struct Notice: Equatable {
        var text: String
        var error: Bool
    }

    private var workspace: Workspace? { store.selectedWorkspace }
    private var view: PlaybookView? { store.playbook(for: workspace?.id) }

    /// The server's text for the scope on screen ("" for a Workspace with no override).
    private var serverText: String {
        guard let view else { return "" }
        return scope == .global ? view.global : (view.workspace ?? "")
    }

    private var draft: Binding<String> {
        Binding(get: { drafts[scope] ?? serverText }, set: { drafts[scope] = $0 })
    }

    private var dirty: Bool { drafts[scope].map { $0 != serverText } ?? false }
    private var hasOverride: Bool { view?.workspace != nil }
    private var showsEmptyOverride: Bool { scope == .workspace && !hasOverride && !creatingOverride }

    private var canSave: Bool {
        guard dirty, !busy else { return false }
        // A new override needs some text; an existing one may be emptied on purpose.
        if scope == .workspace && !hasOverride { return !(drafts[scope] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return true
    }

    private var canReset: Bool {
        guard let view, !busy else { return false }
        return scope == .global ? view.global != view.defaultText : hasOverride
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: 1)
            HStack(spacing: 0) {
                editorColumn
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                Rectangle().fill(Theme.line).frame(width: 1)
                historyColumn
                    .frame(width: 320)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(Theme.canvas)
            }
        }
        .frame(width: 960, height: 680)
        .background(Theme.sheet)
        // The sheet's inner state changes: loading → loaded, the empty override, the notice, the scope swap.
        .motion(Motion.standard, value: view == nil)
        .motion(Motion.standard, value: showsEmptyOverride)
        .motion(Motion.standard, value: scope)
        .motion(Motion.quick, value: dirty)
        .motion(Motion.quick, value: busy)
        .task(id: workspace?.id) {
            scope = workspace == nil ? .global : store.playbookOpenScope
            loadError = await store.loadPlaybook(workspaceId: workspace?.id)
        }
        .onChange(of: scope) {
            notice = nil
            creatingOverride = false
        }
        .onDisappear { store.playbookOpenScope = .global }
        .alert(resetTitle, isPresented: $confirmReset) {
            Button(scope == .global ? "Reset" : "Remove override", role: .destructive) { Task { await reset() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(resetMessage)
        }
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text("Playbook").font(Theme.font(26, .bold)).tracking(-0.9).foregroundStyle(Theme.textStrong)
                Text("How the Workspace agent works. The hard safety rules live in Shephrd and can't be changed here.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(OutlineCapsuleButtonStyle()).keyboardShortcut(.cancelAction)
            }
            Picker("", selection: $scope) {
                Text("Global").tag(PlaybookScope.global)
                if let workspace {
                    Text("This workspace (\(workspace.displayName))").tag(PlaybookScope.workspace)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 440)
        }
        .padding(.horizontal, 24)
        .padding(.top, 22)
        .padding(.bottom, 16)
    }

    // MARK: Editor

    @ViewBuilder private var editorColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
            if view == nil {
                VStack(spacing: 10) {
                    if let problem = loadError {
                        Text("Couldn't read the playbook").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                        Text(problem).font(Theme.font(12.5)).foregroundStyle(Theme.destructive).multilineTextAlignment(.center)
                        Button("Try again") { Task { loadError = await store.loadPlaybook(workspaceId: workspace?.id) } }
                            .buttonStyle(OutlineCapsuleButtonStyle())
                    } else {
                        Spinner(size: 16)
                        Text("Reading the playbook…").font(Theme.font(13)).foregroundStyle(Theme.text)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if showsEmptyOverride {
                emptyOverride
            } else {
                Text(scope == .global
                     ? "Applies to every workspace's agent."
                     : "Layered after the global playbook for \(workspace?.displayName ?? "this workspace"); wins where they conflict.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                TextEditor(text: draft)
                    .font(Theme.mono(12.5))
                    .foregroundStyle(Theme.textStrong)
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).fill(Theme.ink1))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(dirty ? Theme.ink : Theme.line))
                    .frame(maxHeight: .infinity)
                actionRow
            }
            if view != nil { effectiveDisclosure }
        }
        .padding(24)
    }

    private var emptyOverride: some View {
        VStack(spacing: 10) {
            Image(systemName: "square.stack.3d.up").font(.system(size: 22)).foregroundStyle(Theme.icon)
            Text("No override — this workspace uses the global playbook")
                .font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            Text("An override adds rules for \(workspace?.displayName ?? "this workspace") only. It's layered after the global playbook and wins where they conflict.")
                .font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center).frame(maxWidth: 380)
            Button("Create override") {
                withAnimation(Motion.standard) {
                    drafts[.workspace] = ""
                    creatingOverride = true
                }
            }
            .buttonStyle(InkCapsuleButtonStyle())
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 4])))
        .motionTransition(Motion.item)
    }

    private var actionRow: some View {
        HStack(spacing: 10) {
            Button(scope == .global ? "Reset to default…" : "Remove override…") { confirmReset = true }
                .buttonStyle(OutlineCapsuleButtonStyle(foreground: canReset ? Theme.destructive : Theme.textFaint))
                .disabled(!canReset)
            if let notice {
                HStack(spacing: 6) {
                    Image(systemName: notice.error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(notice.error ? Theme.destructive : Theme.ok)
                    Text(notice.text).foregroundStyle(notice.error ? Theme.destructive : Theme.text).lineLimit(2)
                }
                .font(Theme.font(12.5))
                .motionTransition(Motion.item)
            } else if dirty {
                Text("Unsaved changes").font(Theme.font(12.5)).foregroundStyle(Theme.warning)
                    .motionTransition(Motion.item)
            }
            Spacer()
            if busy { Spinner(size: 12) }
            Button("Revert") {
                drafts[scope] = nil
                if scope == .workspace && !hasOverride { creatingOverride = false }
                notice = nil
            }
            .buttonStyle(OutlineCapsuleButtonStyle())
            .disabled(!dirty && !(scope == .workspace && creatingOverride && !hasOverride))
            // Aqua: Save is primary but not "needs you": an ink capsule (it dims itself while disabled).
            Button("Save") { Task { await save() } }
                .buttonStyle(InkCapsuleButtonStyle())
                .disabled(!canSave)
                .keyboardShortcut("s", modifiers: .command)
        }
    }

    private var effectiveDisclosure: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(Motion.standard) { showEffective.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                        .rotationEffect(.degrees(showEffective ? 90 : 0))
                    Text("What the agent sees").font(Theme.font(12.5, .medium))
                    Text(scope == .workspace || hasOverride ? "global + this workspace's override" : "the global playbook")
                        .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
                .foregroundStyle(Theme.text)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if showEffective, let view {
                ScrollView {
                    Text(view.effective)
                        .font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                }
                .frame(height: 170)
                .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
                .motionTransition(Motion.item)
            }
        }
    }

    // MARK: Recent changes

    private var historyColumn: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Recent changes").font(Theme.font(15, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong)
                Spacer()
                if let n = view?.history.count, n > 0 {
                    Text("\(n)").font(Theme.font(12)).foregroundStyle(Theme.textFaint).contentTransition(.numericText())
                }
            }
            .padding(.horizontal, 18).padding(.top, 20).padding(.bottom, 10)
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    let history = view?.history ?? []
                    if history.isEmpty {
                        Text(view == nil ? "" : "No changes yet. Edits by you or the agent show up here, and each can be undone.")
                            .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.horizontal, 8)
                    }
                    ForEach(history) { change in
                        PlaybookChangeRow(change: change, workspaceName: workspace?.displayName, undoing: undoing == change.id) {
                            Task { await undo(change) }
                        }
                        .motionTransition(Motion.item)
                    }
                }
                .padding(.horizontal, 10).padding(.bottom, 12)
                .motion(Motion.standard, value: (view?.history ?? []).map(\.id))
            }
            .defaultScrollAnchor(.top)
        }
    }

    // MARK: Actions

    private func save() async {
        guard let text = drafts[scope] else { return }
        busy = true
        defer { busy = false }
        let edit = PlaybookEdit(scope: scope, workspaceId: scope == .workspace ? workspace?.id : nil, op: .replace, text: text,
                                section: nil, body: nil, rule: nil, reason: "Edited in the app", by: .user)
        if let error = await store.editPlaybook(edit, viewing: workspace?.id) {
            withAnimation(Motion.standard) { notice = Notice(text: error, error: true) }
        } else {
            drafts[scope] = nil
            creatingOverride = false
            withAnimation(Motion.standard) { notice = Notice(text: "Saved — applies on the agent's next turn.", error: false) }
        }
    }

    private func reset() async {
        busy = true
        defer { busy = false }
        let reason = scope == .global ? "Reset to Shephrd's default in the app" : "Removed this workspace's override in the app"
        let edit = PlaybookEdit(scope: scope, workspaceId: scope == .workspace ? workspace?.id : nil, op: .reset, text: nil,
                                section: nil, body: nil, rule: nil, reason: reason, by: .user)
        if let error = await store.editPlaybook(edit, viewing: workspace?.id) {
            withAnimation(Motion.standard) { notice = Notice(text: error, error: true) }
        } else {
            drafts[scope] = nil
            creatingOverride = false
            withAnimation(Motion.standard) {
                notice = Notice(text: scope == .global ? "Reset to the default — applies on the agent's next turn." : "Override removed.", error: false)
            }
        }
    }

    private func undo(_ change: PlaybookChange) async {
        undoing = change.id
        defer { undoing = nil }
        if let error = await store.undoPlaybook(change, viewing: workspace?.id) {
            withAnimation(Motion.standard) { notice = Notice(text: error, error: true) }
        } else {
            // The undone scope's text changed under any draft of it; keep the draft only if it is really an edit.
            if let d = drafts[change.scope], d == (change.scope == .global ? view?.global : view?.workspace) { drafts[change.scope] = nil }
            withAnimation(Motion.standard) { notice = Notice(text: "Undone — applies on the agent's next turn.", error: false) }
        }
    }

    private var resetTitle: String {
        scope == .global ? "Reset the global playbook?" : "Remove \(workspace?.displayName ?? "this workspace")'s override?"
    }

    private var resetMessage: String {
        scope == .global
            ? "Replaces your global playbook with Shephrd's default. You can undo this from Recent changes."
            : "Deletes this workspace's override, so its agent uses the global playbook alone. You can undo this from Recent changes."
    }
}

/// Presents `PlaybookSheet` on `AppStore.showPlaybook`. A view (not the `App` body) reads the flag, so Observation
/// tracks it.
struct PlaybookSheetPresenter: ViewModifier {
    @Environment(AppStore.self) private var store

    func body(content: Content) -> some View {
        @Bindable var store = store
        content.sheet(isPresented: $store.showPlaybook) {
            PlaybookSheet().environment(store).appAppearance()
        }
    }
}

/// One `PlaybookChange`: who, when, what (op + section/rule), why, and Undo. Undone changes are struck through.
struct PlaybookChangeRow: View {
    var change: PlaybookChange
    var workspaceName: String?
    var undoing: Bool
    var onUndo: () -> Void

    private var undone: Bool { change.undoneBy != nil }
    private var canUndo: Bool { !undone && change.op != .undo }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                // Aqua: who changed it is not "needs you": the agent's pill is ink, yours a quiet tint.
                Pill(text: change.by == .agent ? "Agent" : "You", fill: change.by == .agent ? Theme.ink : Theme.ink3,
                     color: change.by == .agent ? Theme.onInk : Theme.textStrong, size: 11)
                Text(change.scope == .global ? "Global" : (workspaceName ?? "Workspace"))
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                Spacer(minLength: 4)
                Text(Fmt.ago(change.at)).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                    .help(Fmt.agoLong(change.at))
            }
            Text(title)
                .font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                .strikethrough(undone, color: Theme.textFaint)
            if let rule = change.rule, !rule.isEmpty {
                Text(rule)
                    .font(Theme.mono(11.5)).foregroundStyle(Theme.text).lineLimit(3)
                    .strikethrough(undone, color: Theme.textFaint)
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
            }
            Text(change.reason).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(3)
            HStack(spacing: 8) {
                if undone {
                    Text("undone").font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textFaint)
                } else if canUndo {
                    Button(action: onUndo) {
                        HStack(spacing: 4) {
                            if undoing { Spinner(size: 9) } else { Image(systemName: "arrow.uturn.backward").font(.system(size: 10, weight: .semibold)) }
                            Text("Undo")
                        }
                    }
                    .buttonStyle(OutlineCapsuleButtonStyle(size: 11.5, horizontal: 9, height: 22))
                    .disabled(undoing)
                }
            }
        }
        .padding(10)
        .opacity(undone ? 0.55 : 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Aqua: a hairline card on the tinted column.
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg + 4, style: .continuous).fill(Theme.sheet))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg + 4, style: .continuous).strokeBorder(Theme.line))
        .padding(.vertical, 3)
        .motion(Motion.standard, value: undone)
    }

    private var title: String {
        let section = change.section.map { "“\($0)”" }
        switch change.op {
        case .replace: return "Edited the text"
        case .setSection: return "Rewrote \(section ?? "a section")"
        case .appendRule: return "Added a rule to \(section ?? "a section")"
        case .removeRule: return "Removed a rule from \(section ?? "a section")"
        case .reset: return change.scope == .global ? "Reset to the default" : "Removed the override"
        case .undo: return "Undid a change"
        case .unknown: return "Changed the playbook"
        }
    }
}
