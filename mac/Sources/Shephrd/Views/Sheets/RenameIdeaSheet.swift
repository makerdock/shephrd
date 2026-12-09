import SwiftUI

/// Rename an idea (its page's "Rename", its sidebar row's menu): a free-text name, prefilled with the current one, and
/// "Suggest a name", which asks the server for the same AI name a new idea gets (`POST /api/ideas/:id/suggest-name`) and
/// puts it in the field to keep or edit. When the model can't answer, the server's fallback (the description's first
/// words) comes back marked, and the sheet says so. Rename sends `POST /api/ideas/:id/rename`: the name changes in the
/// list, ⌘K, the agents' tabs and IDEA.md; the folder never moves.
struct RenameIdeaSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var idea: Idea
    /// "Suggest a name" on the idea page: the sheet opens already asking for one.
    var suggestOnAppear = false
    @State private var name: String
    @State private var suggestion: IdeaNameSuggestion?
    @State private var suggesting: Bool
    @State private var saving = false
    @State private var error: String?
    @FocusState private var fieldFocused: Bool
    /// Off-screen renders: `ImageRenderer` can't draw AppKit text fields, so the field is drawn as plain text there.
    @Environment(\.renderingSnapshot) private var snapshot

    /// Off-screen renders (`--render-idea-rename`) pass the state in.
    init(idea: Idea, suggestOnAppear: Bool = false, name: String? = nil, suggestion: IdeaNameSuggestion? = nil, suggesting: Bool = false, error: String? = nil) {
        self.idea = idea
        self.suggestOnAppear = suggestOnAppear
        _name = State(initialValue: name ?? idea.name)
        _suggestion = State(initialValue: suggestion)
        _suggesting = State(initialValue: suggesting)
        _error = State(initialValue: error)
    }

    private var problem: String? { IdeaRenameForm.problem(name, current: idea.name) }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SheetHeading(title: "Rename idea", subtitle: IdeaRenameForm.footnote(id: idea.id, isNote: idea.isNote))

            VStack(alignment: .leading, spacing: 6) {
                Text("Name").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                HStack(spacing: 8) {
                    if snapshot {
                        SnapshotField(text: name, placeholder: "Name", minHeight: 22)
                    } else {
                        TextField("Name", text: $name)
                            .textFieldStyle(.settingsTextField)
                            .focused($fieldFocused)
                            .onSubmit(save)
                    }
                    Button(action: suggest) {
                        HStack(spacing: 5) {
                            if suggesting && snapshot {
                                // `ImageRenderer` can't draw a spinner.
                                Image(systemName: "hourglass")
                            } else if suggesting {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "sparkles")
                            }
                            Text(suggesting ? "Suggesting…" : "Suggest a name")
                        }
                    }
                    .disabled(suggesting || saving)
                    .help("Ask AI for a short name from the idea's description, the same naming a new idea gets")
                }
                caption
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(saving ? "Renaming…" : "Rename", action: save)
                    .buttonStyle(.settingsPrimary)
                    .keyboardShortcut(.defaultAction)
                    .disabled(saving || problem != nil)
            }
        }
        .padding(24)
        .frame(width: 480)
        // Suggesting → the suggestion and where it came from, the validation line, saving → saved or the reason.
        .motion(Motion.quick, value: suggesting)
        .motion(Motion.quick, value: saving)
        .motion(value: suggestion?.name)
        .motion(value: error)
        .motion(value: problem)
        .settingsSheet()
        .onAppear {
            fieldFocused = true
            if suggestOnAppear, !snapshot { suggest() }
        }
    }

    /// Under the field: the request's error, else where the suggestion came from, else why Rename is off.
    @ViewBuilder private var caption: some View {
        if let error {
            Text(error).font(Theme.font(11.5)).foregroundStyle(Theme.destructive)
                .fixedSize(horizontal: false, vertical: true).motionTransition(Motion.item)
        } else if let suggestion, IdeaRenameForm.cleaned(name) == suggestion.name {
            Label(suggestion.caption, systemImage: suggestion.isAI ? "sparkles" : "exclamationmark.triangle")
                .font(Theme.font(11.5))
                .foregroundStyle(suggestion.isAI ? Theme.text : Theme.warning)
                .fixedSize(horizontal: false, vertical: true).motionTransition(Motion.item)
        } else if let problem, !problem.isEmpty {
            Text(problem).font(Theme.font(11.5)).foregroundStyle(Theme.warning).motionTransition(Motion.item)
        }
    }

    private func suggest() {
        suggesting = true
        error = nil
        Task {
            switch await store.suggestIdeaName(idea) {
            case .success(let s):
                suggestion = s
                name = s.name
            case .failure(let e):
                error = "Couldn't suggest a name: \(e.message)"
            }
            suggesting = false
        }
    }

    private func save() {
        guard problem == nil, !saving else { return }
        saving = true
        error = nil
        Task {
            let result = await store.renameIdea(idea, to: name)
            saving = false
            switch result {
            case .failure(let e):
                // The sheet stays open with the reason.
                error = e.message
                return
            case .success(let note):
                // Renamed; a tab that kept its old label is only worth a toast.
                if let note { store.toast = note }
            }
            dismiss()
        }
    }
}
