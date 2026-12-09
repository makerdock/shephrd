import SwiftUI

// A note idea on the phone (#96): a title and a line jotted in the Ideas list, with no folder, checklist or agent yet.
// Title and note are editable (Save); "Start checklist" makes it a real idea on the Mac (its folder, its planning
// agent, the PRD under way) and shows that idea's page; Delete removes the note (the server never deletes a folder).

struct IdeaNotePage: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let idea: Idea
    @State private var title = ""
    @State private var note = ""
    @State private var busy = false
    @State private var error: String?
    @State private var confirmDelete = false
    /// The real idea the note became: its page replaces this one.
    @State private var started: IdeaLink?

    private var changed: Bool {
        title.trimmingCharacters(in: .whitespacesAndNewlines) != idea.name || note.trimmingCharacters(in: .whitespacesAndNewlines) != idea.pitch
    }

    var body: some View {
        Form {
            Section {
                TextField("Title", text: $title).font(Theme.text(.headline))
                TextField("A line about it", text: $note, axis: .vertical).lineLimit(3...10)
            } header: {
                Label("Note · not started", systemImage: "note.text")
            } footer: {
                Text("Starting the checklist makes a folder for it on your Mac, and a planning agent writes the PRD, then flows, screens and branding, each for your approval.")
            }
            Section {
                Button(action: start) {
                    HStack {
                        Text("Start checklist").fontWeight(.semibold)
                        Spacer()
                        if busy { ProgressView() }
                    }
                }
                if changed { Button("Save", action: save) }
                Button("Delete note", role: .destructive) { confirmDelete = true }
            }
            .disabled(busy)
            if let error {
                Section { Text(error).font(Theme.text(.footnote)).foregroundStyle(Theme.destructive) }
            }
        }
        .scrollContentBackground(.hidden)
        .onAppear { title = idea.name; note = idea.pitch }
        .confirmationDialog("Delete this note?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive, action: delete)
        }
        .navigationDestination(item: $started) { link in IdeaPage(ideaId: link.id) }
    }

    private func save() {
        busy = true
        Task {
            error = await store.updateIdeaNote(idea.id, title: title, note: note)
            busy = false
        }
    }

    private func start() {
        busy = true
        Task {
            // Unsaved edits go with it: the folder gets what you see.
            if changed, let e = await store.updateIdeaNote(idea.id, title: title, note: note) { error = e; busy = false; return }
            let r = await store.startIdeaNote(idea.id)
            error = r.error
            busy = false
            if let made = r.idea { started = IdeaLink(id: made.id) }
        }
    }

    private func delete() {
        busy = true
        Task {
            error = await store.deleteIdeaNote(idea.id)
            busy = false
            if error == nil { dismiss() }
        }
    }
}
