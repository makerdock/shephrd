import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Sidebar → Ideas → "New idea" (modelled on `AddWorkspaceSheet`): an optional name, the description (what it is, who
/// it's for), and images (drop, paste, or choose) uploaded one by one through `POST /api/ideas/uploads` as they are
/// added. Create sends `POST /api/ideas` (`NewIdeaRequest`): the server makes the idea folder and starts its planning
/// agent; on success the idea's page opens. The server's `{error}` shows inline; the idea is made even when its agent
/// couldn't start (`agentError`, shown as a toast; the page has "Start agent").
struct NewIdeaSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var description: String
    @State private var attachments: [NewIdeaAttachment]
    @State private var busy = false
    @State private var error: String?
    @State private var dropTargeted = false
    /// Off-screen renders: `ImageRenderer` can't draw AppKit text fields, so the fields are drawn as plain text there.
    @Environment(\.renderingSnapshot) private var snapshot

    /// Off-screen renders (`--render-new-idea`) pass the fields in.
    init(name: String = "", description: String = "", attachments: [NewIdeaAttachment] = [], error: String? = nil) {
        _name = State(initialValue: name)
        _description = State(initialValue: description)
        _attachments = State(initialValue: attachments)
        _error = State(initialValue: error)
    }

    private var uploading: Bool { attachments.contains { $0.path == nil && $0.error == nil } }
    private var problem: String? {
        NewIdeaForm.problem(name: name, description: description, attachments: attachments.count)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 4) {
                Text("New idea").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Shephrd makes a folder for it in your ideas folder and a planning agent shapes it: a PRD, user flows, screens and branding, each one for you to approve.")
                    .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Name").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                if snapshot {
                    SnapshotField(text: name, placeholder: "Optional: taken from the description when empty", minHeight: 22)
                } else {
                    TextField("Optional: taken from the description when empty", text: $name).textFieldStyle(.roundedBorder)
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Description").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Group {
                    if snapshot {
                        Text(description).font(Theme.font(13)).foregroundStyle(Theme.textStrong).lineSpacing(3)
                            .padding(.horizontal, 5).padding(.vertical, 1).frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
                    } else {
                        TextEditor(text: $description)
                            .font(Theme.font(13))
                            .scrollContentBackground(.hidden)
                    }
                }
                    .padding(6)
                    // At least six lines.
                    .frame(minHeight: 132)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink1))
                    .overlay(alignment: .topLeading) {
                        if description.isEmpty {
                            Text("What is it, who is it for, what should it feel like? Paste notes, links, anything.")
                                .font(Theme.font(13)).foregroundStyle(Theme.textFaint)
                                .padding(.horizontal, 11).padding(.vertical, 6)
                                .allowsHitTesting(false)
                        }
                    }
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(dropTargeted ? Theme.accent : Theme.line))
            }

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Text("Images").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("Drop, paste or choose up to \(NewIdeaForm.maxAttachments): sketches, screenshots, references.")
                        .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                    Spacer()
                    Button("Paste") { paste() }.disabled(attachments.count >= NewIdeaForm.maxAttachments)
                    Button("Choose…") { choose() }.disabled(attachments.count >= NewIdeaForm.maxAttachments)
                }
                if !attachments.isEmpty {
                    HStack(spacing: 10) {
                        ForEach(attachments) { a in
                            NewIdeaThumbnail(attachment: a) { attachments.removeAll { $0.id == a.id } }
                        }
                    }
                }
            }

            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack {
                if let problem, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(problem).font(Theme.font(11.5)).foregroundStyle(Theme.warning)
                }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(busy ? "Creating…" : uploading ? "Uploading…" : "Create") { create() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || uploading || problem != nil)
            }
        }
        .padding(24)
        .frame(width: 560)
        .background(Theme.canvas)
        .onDrop(of: DroppedImages.types, isTargeted: $dropTargeted) { providers in
            add(providers)
            return true
        }
        .onPasteCommand(of: [.image, .fileURL]) { providers in add(providers) }
    }

    // MARK: Attachments

    private func add(_ providers: [NSItemProvider]) {
        let room = NewIdeaForm.maxAttachments - attachments.count
        guard room > 0 else { error = "At most \(NewIdeaForm.maxAttachments) images."; return }
        for provider in providers.prefix(room) {
            Task {
                guard let (data, type) = await DroppedImages.load(provider) else { return }
                upload(data, type)
            }
        }
    }

    private func paste() {
        let pb = NSPasteboard.general
        let files = (pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingContentsConformToTypes: [UTType.image.identifier]]) as? [URL]) ?? []
        if !files.isEmpty {
            for url in files.prefix(NewIdeaForm.maxAttachments - attachments.count) { addFile(url) }
        } else if let image = NSImage(pasteboard: pb), let tiff = image.tiffRepresentation,
                  let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
            upload(png, "image/png")
        } else {
            error = "There's no image on the clipboard."
        }
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [.image]
        panel.prompt = "Add"
        guard panel.runModal() == .OK else { return }
        for url in panel.urls.prefix(NewIdeaForm.maxAttachments - attachments.count) { addFile(url) }
    }

    private func addFile(_ url: URL) {
        let provider = NSItemProvider(contentsOf: url) ?? NSItemProvider()
        Task {
            guard let (data, type) = await DroppedImages.load(provider) else { error = "\(url.lastPathComponent) isn't an image."; return }
            upload(data, type)
        }
    }

    /// Adds a thumbnail at once and uploads in the background; the server's path replaces the spinner.
    private func upload(_ data: Data, _ contentType: String) {
        guard attachments.count < NewIdeaForm.maxAttachments else { return }
        let a = NewIdeaAttachment(image: NSImage(data: data))
        attachments.append(a)
        error = nil
        Task {
            do {
                let up = try await store.api.uploadIdeaImage(data: data, contentType: contentType)
                if let i = attachments.firstIndex(where: { $0.id == a.id }) { attachments[i].path = up.path }
            } catch {
                if let i = attachments.firstIndex(where: { $0.id == a.id }) { attachments[i].error = AddWorkspaceSheet.message(error) }
                self.error = AddWorkspaceSheet.message(error)
            }
        }
    }

    // MARK: Create

    private func create() {
        guard !busy, !uploading, problem == nil else { return }
        if attachments.contains(where: { $0.error != nil }) {
            error = "Remove the images that didn't upload first."
            return
        }
        busy = true
        error = nil
        let req = NewIdeaForm.request(name: name, description: description, attachments: attachments.compactMap(\.path))
        Task {
            do {
                let result = try await store.api.createIdea(req)
                store.upsertIdea(result.idea)
                store.openIdea(result.idea.id)
                if let agentError = result.agentError { store.toast = "\(result.idea.name) is made; its agent didn't start: \(agentError)" }
                dismiss()
            } catch {
                self.error = AddWorkspaceSheet.message(error)
            }
            busy = false
        }
    }
}

/// One image added to a new idea: its thumbnail, then the server path once `POST /ideas/uploads` answered.
struct NewIdeaAttachment: Identifiable {
    let id = UUID()
    var image: NSImage?
    var path: String?
    var error: String?
}

struct NewIdeaThumbnail: View {
    var attachment: NewIdeaAttachment
    var remove: () -> Void

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2)
            if let image = attachment.image {
                Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
            }
            if attachment.error != nil {
                Rectangle().fill(Color.black.opacity(0.5))
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.warning)
            } else if attachment.path == nil {
                Rectangle().fill(Color.black.opacity(0.4))
                Spinner(size: 14, color: Theme.textStrong)
            }
        }
        .frame(width: 72, height: 72)
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSm))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(attachment.error != nil ? Theme.warning : Theme.line))
        .overlay(alignment: .topTrailing) {
            Button(action: remove) {
                Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.textStrong)
                    .frame(width: 18, height: 18)
                    .background(Circle().fill(Theme.raised))
                    .overlay(Circle().strokeBorder(Theme.line))
            }
            .buttonStyle(.plain)
            .padding(3)
            .help("Remove")
        }
        .help(attachment.error ?? attachment.path ?? "Uploading…")
    }
}

/// A text field as an off-screen render draws it (`--render-new-idea`): the text, or its placeholder, in a field frame.
struct SnapshotField: View {
    var text: String
    var placeholder: String
    var minHeight: CGFloat

    var body: some View {
        Text(text.isEmpty ? placeholder : text).font(Theme.font(13)).foregroundStyle(text.isEmpty ? Theme.textFaint : Theme.textStrong)
            .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
            .padding(.horizontal, 7)
            .background(RoundedRectangle(cornerRadius: 5).fill(Theme.ink2))
            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Theme.line))
    }
}
