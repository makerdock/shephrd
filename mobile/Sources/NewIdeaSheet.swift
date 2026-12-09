import PhotosUI
import SwiftUI

/// "+" on the Ideas list: start an idea from a description. An optional name, the description (several lines), up to
/// five images from the photo library (shrunk and uploaded at once through the composer's `AttachmentTray`, to
/// `POST /api/ideas/uploads`), and Create → `POST /api/ideas` (`MobileStore.createIdea`): the Mac makes the folder and
/// starts its planning agent. `onCreated` gets the idea; the list pushes its page once the sheet has gone.
struct NewIdeaSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var onCreated: (Idea) -> Void
    @State private var name = ""
    @State private var description = ""
    @State private var tray = AttachmentTray()
    @State private var picked: [PhotosPickerItem] = []
    @State private var creating = false
    @State private var error: String?
    @FocusState private var focus: Field?

    private enum Field { case name, description }

    /// Uploads for a new idea aren't tied to one yet: they go to the ideas' upload folder (`MobileStore.upload`).
    private static let uploadKey = ChatTarget.ideaUploads("new")

    private var trimmed: String { description.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canCreate: Bool { !trimmed.isEmpty && tray.ready && !creating }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name (optional)", text: $name)
                        .focused($focus, equals: .name)
                        .submitLabel(.next)
                        .onSubmit { focus = .description }
                } footer: {
                    Text("Left empty, the Mac names it from the description's first line.")
                }
                Section("Description") {
                    TextField("What is it, who is it for, what should it do?", text: $description, axis: .vertical)
                        .lineLimit(6...14)
                        .focused($focus, equals: .description)
                }
                let noImages = tray.isEmpty
                Section {
                    if !noImages {
                        AttachmentStrip(tray: tray) { id in tray.retry(id, workspaceId: Self.uploadKey, store: store) }
                    }
                    PhotosPicker(selection: $picked, maxSelectionCount: max(1, tray.room), selectionBehavior: .ordered, matching: .images,
                                 preferredItemEncoding: .compatible) {
                        Label(noImages ? "Add images" : "Add more images", systemImage: "photo.on.rectangle")
                    }
                    .disabled(tray.room == 0)
                } header: {
                    Text("Images")
                } footer: {
                    Text("Sketches, screenshots or references, up to five. They go next to the description in the idea's folder.")
                }
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Theme.destructive) }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.sheet)
            // The sheet's inner changes: the image strip appearing, an error line, Create → the spinner.
            .motion(value: tray.isEmpty)
            .motion(value: error)
            .motion(Motion.quick, value: creating)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("New idea")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(creating) }
                ToolbarItem(placement: .confirmationAction) {
                    if creating {
                        ProgressView()
                    } else {
                        Button("Create") { create() }.disabled(!canCreate)
                    }
                }
            }
            .onChange(of: picked) { _, items in
                guard !items.isEmpty else { return }
                picked = []
                Task {
                    var data: [Data] = []
                    for item in items { if let d = await item.imageData() { data.append(d) } }
                    tray.add(data, workspaceId: Self.uploadKey, store: store)
                }
            }
            .onAppear { focus = .description }
        }
        .interactiveDismissDisabled(creating || !trimmed.isEmpty)
    }

    private func create() {
        creating = true
        error = nil
        Task {
            do {
                let idea = try await store.createIdea(description: trimmed, name: name, attachments: tray.paths)
                creating = false
                onCreated(idea)
                dismiss()
            } catch {
                creating = false
                self.error = (error as? LanClient.Failure).flatMap { f in
                    if case .http(_, let body) = f { return MobileStore.serverError(body) ?? body } else { return nil }
                } ?? error.localizedDescription
            }
        }
    }
}
