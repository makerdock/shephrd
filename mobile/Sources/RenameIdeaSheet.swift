import SwiftUI

// Rename an idea on the phone (a row's long-press, the idea page's ⋯ menu): a free-text name, prefilled with the current
// one, and "Suggest a name", the same AI naming a new idea gets (`POST /api/ideas/:id/suggest-name`), put in the field to
// keep or edit. When the model can't answer, the server's fallback comes back marked and the sheet says so. Save sends
// `POST /api/ideas/:id/rename`: the name changes everywhere; the idea's folder on the Mac never moves.

struct RenameIdeaSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let idea: Idea
    /// "Suggest a name" in the ⋯ menu: the sheet opens already asking for one.
    var suggestOnAppear = false
    @State private var name: String
    @State private var suggestion: IdeaNameSuggestion?
    @State private var suggesting = false
    @State private var saving = false
    @State private var error: String?
    @FocusState private var focused: Bool

    /// `name` / `suggestion`: a state to open in (the `-ideaRenameFixture` screenshots); else the current name.
    init(idea: Idea, suggestOnAppear: Bool = false, name: String? = nil, suggestion: IdeaNameSuggestion? = nil) {
        self.idea = idea
        self.suggestOnAppear = suggestOnAppear
        _name = State(initialValue: name ?? idea.name)
        _suggestion = State(initialValue: suggestion)
    }

    private var problem: String? { IdeaRenameForm.problem(name, current: idea.name) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $name)
                        .font(Theme.text(.headline))
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit(save)
                    Button(action: suggest) {
                        HStack {
                            Label(suggesting ? "Suggesting…" : "Suggest a name", systemImage: "sparkles")
                            Spacer()
                            if suggesting { ProgressView() }
                        }
                    }
                    .disabled(suggesting || saving)
                } header: {
                    Text("Name")
                } footer: {
                    caption
                }
                if let error {
                    Section { Text(error).font(Theme.text(.footnote)).foregroundStyle(Theme.destructive) }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.sheet)
            // "Suggesting…" → the suggestion and its caption, or an error line.
            .motion(Motion.quick, value: suggesting)
            .motion(value: suggestion?.name)
            .motion(value: error)
            .navigationTitle("Rename idea")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save", action: save).disabled(saving || problem != nil)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            focused = !suggestOnAppear && suggestion == nil
            if suggestOnAppear { suggest() }
        }
    }

    /// Where the suggestion in the field came from, else what a rename touches.
    @ViewBuilder private var caption: some View {
        if let suggestion, IdeaRenameForm.cleaned(name) == suggestion.name {
            Label(suggestion.caption, systemImage: suggestion.isAI ? "sparkles" : "exclamationmark.triangle")
                .foregroundStyle(suggestion.isAI ? Theme.text2 : HomeTone.warning)
        } else {
            Text(IdeaRenameForm.footnote(id: idea.id, isNote: idea.isNote))
        }
    }

    private func suggest() {
        suggesting = true
        error = nil
        Task {
            switch await store.suggestIdeaName(idea.id) {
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
            let result = await store.renameIdea(idea.id, to: name)
            saving = false
            switch result {
            case .failure(let e):
                error = e.message
            case .success:
                // A tab on the Mac that kept its old label doesn't matter on the phone: the name changed.
                dismiss()
            }
        }
    }
}
