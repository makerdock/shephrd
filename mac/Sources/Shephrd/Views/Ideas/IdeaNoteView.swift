import SwiftUI

/// The page of a note idea (#96): a title and a line jotted in the sidebar's quick-add field, with no folder, checklist
/// or agent yet. The title and note are editable (saved with Save); "Start checklist" makes it a real idea (its folder,
/// its planning agent, the PRD under way) and opens that page; Delete removes the note (never a folder idea).
struct IdeaNoteView: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    @State private var title = ""
    @State private var note = ""
    @State private var busy: Busy?
    @State private var error: String?
    @State private var confirmDelete = false
    @Environment(\.renderingSnapshot) private var snapshot

    enum Busy { case saving, starting, deleting }

    private var changed: Bool {
        title.trimmingCharacters(in: .whitespacesAndNewlines) != idea.name || note.trimmingCharacters(in: .whitespacesAndNewlines) != idea.pitch
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 8) {
                Image(systemName: "note.text").font(.system(size: 13)).foregroundStyle(Theme.icon)
                Text("Note").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text)
                Text("· not started").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
            }
            Group {
                // Off-screen renders draw no text fields (`ImageRenderer`): the title as text there.
                if snapshot { Text(title) } else { TextField("Title", text: $title).textFieldStyle(.plain) }
            }
            .font(Theme.font(22, .semibold))
            .foregroundStyle(Theme.textStrong)
            Group {
                if snapshot {
                    Text(note.isEmpty ? "Add a line about it…" : note)
                        .foregroundStyle(note.isEmpty ? Theme.textFaint : Theme.text)
                        .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
                } else {
                    TextEditor(text: $note).scrollContentBackground(.hidden).frame(minHeight: 120)
                }
            }
            .font(Theme.font(14.5))
            .padding(10)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))

            HStack(spacing: 10) {
                Button(action: start) {
                    HStack(spacing: 6) {
                        if busy == .starting { ProgressView().controlSize(.mini) }
                        Text(busy == .starting ? "Starting…" : "Start checklist")
                    }
                }
                .buttonStyle(PrimaryButtonStyle())
                .help("Makes its folder in the ideas folder and starts a planning agent on the PRD")
                if changed {
                    Button(busy == .saving ? "Saving…" : "Save", action: save).buttonStyle(QuietButtonStyle())
                }
                Spacer()
                IdeaArchiveButton(idea: idea).labelStyle(.titleOnly).buttonStyle(QuietButtonStyle())
                Button("Delete", role: .destructive) { confirmDelete = true }
                    .buttonStyle(QuietButtonStyle(foreground: Theme.warning))
            }
            .disabled(busy != nil)
            Text("Starting the checklist makes a folder for it, a planning agent writes the PRD, then flows, screens and branding, each for your approval.")
                .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                .fixedSize(horizontal: false, vertical: true)
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 32)
        .padding(.vertical, 26)
        .frame(maxWidth: 720, maxHeight: .infinity, alignment: .topLeading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear { title = idea.name; note = idea.pitch }
        .onChange(of: idea.id) { title = idea.name; note = idea.pitch; error = nil }
        .confirmationDialog("Delete the note \u{201C}\(idea.name)\u{201D}?", isPresented: $confirmDelete) {
            Button("Delete", role: .destructive, action: delete)
        }
    }

    private func save() {
        busy = .saving
        Task {
            error = await store.updateIdeaNote(idea, title: title, note: note)
            busy = nil
        }
    }

    private func start() {
        busy = .starting
        Task {
            // Unsaved edits go with it: save first, so the folder gets what you see.
            if changed, let e = await store.updateIdeaNote(idea, title: title, note: note) { error = e; busy = nil; return }
            error = await store.startIdeaNote(idea)
            busy = nil
        }
    }

    private func delete() {
        busy = .deleting
        Task {
            error = await store.deleteIdeaNote(idea)
            busy = nil
        }
    }
}
