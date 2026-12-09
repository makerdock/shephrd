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
        // Aqua redesign: the idea page's language for a note. The title is the huge page title (still editable in
        // place), "Note · not started" is its status sentence, the note sits in a hairline box (radius 18), and the
        // actions are capsules: Start checklist is the primary ink one, the rest outlined.
        VStack(alignment: .leading, spacing: 14) {
            Group {
                // Off-screen renders draw no text fields (`ImageRenderer`): the title as text there.
                if snapshot { Text(title) } else { TextField("Title", text: $title).textFieldStyle(.plain) }
            }
            .font(Theme.font(IdeaTitleBlock.titleSizes.huge, .bold))
            .tracking(-0.045 * IdeaTitleBlock.titleSizes.huge)
            .foregroundStyle(Theme.textStrong)
            .lineLimit(1)
            .minimumScaleFactor(0.5)
            HStack(spacing: 10) {
                Text("Note.").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Not started").font(Theme.font(15)).foregroundStyle(Theme.text)
            }
            Group {
                if snapshot {
                    Text(note.isEmpty ? "Add a line about it…" : note)
                        .foregroundStyle(note.isEmpty ? Theme.textFaint : Theme.textStrong)
                        .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
                } else {
                    TextEditor(text: $note).scrollContentBackground(.hidden).frame(minHeight: 120)
                }
            }
            .font(Theme.font(16))
            .padding(14)
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
            .padding(.top, 8)

            HStack(spacing: 6) {
                Button(action: start) {
                    HStack(spacing: 6) {
                        if busy == .starting { Spinner(size: 10, color: Theme.onInk) }
                        Text(busy == .starting ? "Starting…" : "Start checklist").contentTransition(.opacity)
                    }
                }
                .buttonStyle(PageCapsuleStyle(kind: .ink, height: 34, horizontal: 16))
                .help("Makes its folder in the ideas folder and starts a planning agent on the PRD")
                if changed {
                    Button(busy == .saving ? "Saving…" : "Save", action: save).buttonStyle(PageCapsuleStyle(height: 34, horizontal: 14))
                        .motionTransition(Motion.item)
                }
                Spacer()
                IdeaArchiveButton(idea: idea).labelStyle(.titleOnly).buttonStyle(PageCapsuleStyle(kind: .quiet, height: 34))
                Button("Delete", role: .destructive) { confirmDelete = true }
                    .buttonStyle(PageCapsuleStyle(kind: .destructive, height: 34, horizontal: 14))
            }
            .disabled(busy != nil)
            .padding(.top, 4)
            Text("Starting the checklist makes a folder for it, a planning agent writes the PRD, then flows, screens and branding, each for your approval.")
                .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, IdeaView.margin)
        .padding(.top, 34)
        .padding(.bottom, 26)
        .frame(maxWidth: 760, maxHeight: .infinity, alignment: .topLeading)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Save appearing once something changed, an error appearing, a button going busy.
        .motion(Motion.standard, value: changed)
        .motion(Motion.standard, value: error)
        .motion(Motion.standard, value: busy)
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
