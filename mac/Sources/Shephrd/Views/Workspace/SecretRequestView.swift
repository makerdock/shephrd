import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// An agent's `request_secret` on its Needs-you card (`AttentionItem.secret`): who is asking, the key name, why, and the
/// env file it goes into, with a secure paste field (an eye to show it), Save and Cancel. Save sends the value once with
/// `POST /api/secrets/:id/answer`; the server writes it into the file and the agent only hears that it was saved. The
/// value lives in this view's state until then and is cleared on Save, Cancel and when the card goes.
/// A `file` request (`request.isFile`, e.g. an Apple push `.p8`) shows `SecretFileForm` instead: drop a file on the card or
/// Choose file…, then Upload (`POST /api/secrets/:id/file`); a wrong type or a too-big file is refused on the card.
struct SecretRequestView: View {
    @Environment(AppStore.self) private var store
    var request: SecretRequest
    @State private var value = ""
    @State private var reveal = false
    @State private var error: String?
    @FocusState private var focused: Bool

    private var saving: Bool { store.savingSecrets.contains(request.id) }
    private var trimmed: String { value.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        if request.isFile { SecretFileForm(request: request) } else { pasteForm }
    }

    private var pasteForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                PromptChip(text: request.name, system: "key.fill")
                if request.replaces { PromptChip(text: "replaces the current value") }
            }
            Text(SecretLinks.attributed(request.why, markdown: false)).font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                .tint(Theme.accent)
                .fixedSize(horizontal: false, vertical: true)
            if !request.howTo.isEmpty { SecretHowToBox(markdown: request.howTo) }
            HStack(spacing: 5) {
                Image(systemName: "doc.text").font(.system(size: 10))
                Text(request.displayTarget).font(Theme.mono(11)).lineLimit(1).truncationMode(.middle)
            }
            .foregroundStyle(Theme.textFaint)
            .help(request.target)
            field
            if let error {
                Text(error).font(Theme.font(11.5)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            }
            // The note has a line of its own and the buttons the next one (the user's request): side by side in the
            // column, the note wrapped to three short lines beside them.
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "lock.fill").font(.system(size: 9.5))
                Text("Goes straight into the file. The agent never sees it.").font(Theme.font(11))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(Theme.textFaint)
            HStack(spacing: 8) {
                Spacer()
                if saving { Spinner(size: 11, color: Theme.text) }
                Button("Cancel") { send(nil) }
                    .buttonStyle(QuietButtonStyle(fill: .clear, foreground: Theme.text, size: 12, horizontal: 8, vertical: 3))
                // Aqua: the button that answers the card is the aqua field with `onField` text, a capsule.
                Button("Save") { send(trimmed) }
                    .buttonStyle(QuietButtonStyle(fill: Theme.field, foreground: Theme.onField, size: 12.5, horizontal: 16, radius: 99))
                    .disabled(trimmed.isEmpty)
                    .keyboardShortcut(.defaultAction)
            }
            .foregroundStyle(Theme.textFaint)
        }
        .disabled(saving)
        .opacity(saving ? 0.7 : 1)
        .onDisappear { value = "" }
    }

    private var field: some View {
        HStack(spacing: 6) {
            Group {
                if reveal {
                    TextField("Paste \(request.name)", text: $value)
                } else {
                    SecureField("Paste \(request.name)", text: $value)
                }
            }
            .textFieldStyle(.plain)
            .font(Theme.mono(12.5))
            .foregroundStyle(Theme.textStrong)
            .focused($focused)
            .onSubmit { if !trimmed.isEmpty { send(trimmed) } }
            .autocorrectionDisabled()
            Button {
                if let s = NSPasteboard.general.string(forType: .string) { value = s.trimmingCharacters(in: .whitespacesAndNewlines) }
            } label: {
                Image(systemName: "doc.on.clipboard").font(.system(size: 11))
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.textFaint)
            .help("Paste from the clipboard")
            Button { reveal.toggle() } label: {
                Image(systemName: reveal ? "eye.slash" : "eye").font(.system(size: 11))
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.textFaint)
            .help(reveal ? "Hide" : "Show")
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(focused ? Theme.ink : Theme.line))
        .motion(Motion.quick, value: focused)
    }

    private func send(_ v: String?) {
        error = nil
        Task {
            let failed = await store.answerSecret(request, value: v)
            if let failed { error = failed } else { value = ""; reveal = false }
        }
    }
}

/// A file the user picked or dropped, held in memory until Upload and dropped with the card.
struct PickedSecretFile: Equatable {
    var name: String
    var size: Int
    var data: Data
}

/// The `file` half of a secret card: a drop target (dashed, tints to the accent while a file is over it) with a "Choose
/// file…" button, the file once attached (name, size, a remove button), the refusal when it is the wrong type or too big,
/// and Upload / Cancel. Nothing leaves the Mac until Upload; the bytes are not logged or kept after.
struct SecretFileForm: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    var request: SecretRequest
    @State private var picked: PickedSecretFile?
    @State private var error: String?
    @State private var targeted = false
    @State private var choosing = false

    init(request: SecretRequest, picked: PickedSecretFile? = nil, error: String? = nil, targeted: Bool = false) {
        self.request = request
        _picked = State(initialValue: picked)
        _error = State(initialValue: error)
        _targeted = State(initialValue: targeted)
    }

    private var saving: Bool { store.savingSecrets.contains(request.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                PromptChip(text: request.name, system: "key.fill")
                PromptChip(text: request.acceptLabel, system: "doc")
                if request.replaces { PromptChip(text: "replaces the current file") }
            }
            Text(SecretLinks.attributed(request.why, markdown: false)).font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                .tint(Theme.accent)
                .fixedSize(horizontal: false, vertical: true)
            if !request.howTo.isEmpty { SecretHowToBox(markdown: request.howTo) }
            HStack(spacing: 5) {
                Image(systemName: "folder").font(.system(size: 10))
                Text(request.displayTarget).font(Theme.mono(11)).lineLimit(1).truncationMode(.middle)
            }
            .foregroundStyle(Theme.textFaint)
            .help(request.target)
            dropZone
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill").font(Theme.font(11.5)).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // The note has a line of its own and the buttons the next one (the user's request): side by side in the
            // column, the note wrapped to three short lines beside them.
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "lock.fill").font(.system(size: 9.5))
                Text("Stored on the server, mode 600. The agent only gets the path.").font(Theme.font(11))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(Theme.textFaint)
            HStack(spacing: 8) {
                Spacer()
                if saving { Spinner(size: 11, color: Theme.text) }
                Button("Cancel") { cancel() }
                    .buttonStyle(QuietButtonStyle(fill: .clear, foreground: Theme.text, size: 12, horizontal: 8, vertical: 3))
                // Aqua: the button that answers the card is the aqua field with `onField` text, a capsule.
                Button("Upload") { upload() }
                    .buttonStyle(QuietButtonStyle(fill: Theme.field, foreground: Theme.onField, size: 12.5, horizontal: 16, radius: 99))
                    .disabled(picked == nil)
                    .opacity(picked == nil ? 0.45 : 1)
                    .keyboardShortcut(.defaultAction)
            }
            .foregroundStyle(Theme.textFaint)
        }
        .disabled(saving)
        .opacity(saving ? 0.7 : 1)
        .onDisappear { picked = nil }
        .fileImporter(isPresented: $choosing, allowedContentTypes: allowedTypes, allowsMultipleSelection: false) { result in
            if case .success(let urls) = result, let url = urls.first {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                attach(url)
            }
        }
    }

    /// The zone, taking drops. An off-screen render draws a drop target as a "prohibited" sign, so a snapshot gets it bare.
    @ViewBuilder private var dropZone: some View {
        if rendering {
            zone
        } else {
            zone.onDrop(of: [.fileURL], isTargeted: $targeted) { providers in
                guard let p = providers.first else { return false }
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    if let url { Task { @MainActor in attach(url) } }
                }
                return true
            }
        }
    }

    private var zone: some View {
        VStack(spacing: 7) {
            if let picked {
                HStack(spacing: 8) {
                    Image(systemName: "doc.fill").font(.system(size: 15)).foregroundStyle(Theme.accent)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(picked.name).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.middle)
                        Text(SecretRequest.sizeText(picked.size)).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                    }
                    Spacer(minLength: 8)
                    Button("Replace") { choosing = true }
                        .buttonStyle(OutlineCapsuleButtonStyle(size: 11.5, horizontal: 9, height: 22))
                    Button { self.picked = nil; error = nil } label: { Image(systemName: "xmark.circle.fill").font(.system(size: 13)) }
                        .buttonStyle(.plain).foregroundStyle(Theme.textFaint).help("Remove the file")
                }
            } else {
                Image(systemName: targeted ? "arrow.down.doc.fill" : "arrow.down.doc").font(.system(size: 20, weight: .regular))
                    .foregroundStyle(targeted ? Theme.accent : Theme.textFaint)
                Text(targeted ? "Drop to attach" : "Drop \(request.acceptLabel) here").font(Theme.font(12.5, .medium))
                    .foregroundStyle(targeted ? Theme.textStrong : Theme.text)
                if !targeted {
                    HStack(spacing: 5) {
                        Text("or").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                        Button("Choose file…") { choosing = true }
                            .buttonStyle(OutlineCapsuleButtonStyle(size: 11.5, horizontal: 9, height: 22))
                    }
                    Text("Up to \(SecretRequest.sizeText(request.maxBytes))").font(Theme.font(10.5)).foregroundStyle(Theme.textFaint)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: picked == nil ? 92 : 48)
        .padding(.horizontal, 10).padding(.vertical, picked == nil ? 10 : 8)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(targeted ? Theme.field.opacity(0.18) : Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(targeted ? Theme.accent : (error != nil ? Theme.destructive.opacity(0.7) : Theme.line),
                                                                 style: StrokeStyle(lineWidth: targeted ? 1.5 : 1, dash: picked == nil ? [5, 3] : [])))
        .animation(rendering ? nil : Motion.quick, value: targeted)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Drop a \(request.acceptLabel) file here")
    }

    private var allowedTypes: [UTType] {
        let types = request.accept.compactMap { UTType(filenameExtension: String($0.dropFirst())) }
        return types.count == request.accept.count && !types.isEmpty ? types : [.data]
    }

    /// Reads the file once it passes the card's checks (type and size, from the file's attributes first).
    private func attach(_ url: URL) {
        error = nil
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        if let why = request.problem(filename: url.lastPathComponent, size: size) { picked = nil; error = why; return }
        guard let data = try? Data(contentsOf: url) else { picked = nil; error = "Couldn't read that file."; return }
        picked = PickedSecretFile(name: url.lastPathComponent, size: data.count, data: data)
    }

    private func upload() {
        guard let file = picked else { return }
        error = nil
        Task {
            if let failed = await store.answerSecretFile(request, filename: file.name, data: file.data) { error = failed } else { picked = nil }
        }
    }

    private func cancel() {
        error = nil
        Task { if let failed = await store.answerSecret(request, value: nil) { error = failed } }
    }
}

/// `SecretRequest.howTo` on a Mac card: numbered steps in a quiet inset box, links open in the browser.
/// It folds: "How to get it" with a chevron is the box's head, and a click closes the steps to that one line (open to
/// start with, so the steps are read once; the user asked for it to be collapsable).
struct SecretHowToBox: View {
    var markdown: String
    @State private var open = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(reduceMotion ? Motion.reduced : Motion.standard) { open.toggle() }
            } label: {
                HStack(spacing: 6) {
                    FoldChevron(open: open)
                    Text("How to get it").font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("How to get it")
            .accessibilityValue(open ? "expanded" : "collapsed")
            if open {
                SecretHowToView(markdown: markdown, size: 12.5, color: Theme.text, faint: Theme.textFaint, accent: Theme.accent)
                    .motionTransition(.opacity)
            }
        }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
    }
}
