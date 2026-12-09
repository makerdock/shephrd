import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// An agent's `request_secret` on the phone (`AttentionItem.secret`), as the Mac's `SecretRequestView`: the key name,
/// why, the env file, a secure paste field with a show/hide eye and a Paste button, Save and Cancel. Save sends the value
/// once through `MobileStore.answerSecret` (`POST /api/secrets/:id/answer`, on the LAN allowlist); the Mac writes it into
/// the file and the agent only hears that it was saved. The value lives in this view's state until then.
/// A `file` request shows `SecretFileCard` instead: a Files picker (limited to the card's extensions and 1 MB), the picked
/// file's name and size, and Upload (`POST /api/secrets/:id/file`, on the LAN allowlist for paired phones only).
///
/// Aqua redesign: both cards are the aqua "ask" block (`askBlock`, ChatCards.swift): Save / Upload is the ink-on-aqua
/// button, Cancel is quiet, the field is an ink-bordered box.
struct SecretRequestCard: View {
    let request: SecretRequest

    var body: some View {
        if request.isFile { SecretFileCard(request: request) } else { SecretPasteCard(request: request) }
    }
}

private struct SecretPasteCard: View {
    @Environment(MobileStore.self) private var store
    let request: SecretRequest
    @State private var value = ""
    @State private var reveal = false
    @State private var failure: String?
    @FocusState private var focused: Bool

    private var saving: Bool { store.savingSecrets.contains(request.id) }
    private var trimmed: String { value.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                SecretNameChip(name: request.name)
                if request.replaces { AskChip(text: "replaces") }
            }
            Text(SecretLinks.attributed(request.why, markdown: false)).font(.subheadline).foregroundStyle(Theme.onNeedsMuted)
                .tint(Theme.onNeeds)
                .fixedSize(horizontal: false, vertical: true)
            if !request.howTo.isEmpty { SecretHowToBox(markdown: request.howTo) }
            Label(request.target, systemImage: "doc.text")
                .font(.caption.monospaced()).foregroundStyle(Theme.onNeedsMuted)
                .lineLimit(1).truncationMode(.middle)
            HStack(spacing: 10) {
                Group {
                    if reveal {
                        TextField("", text: $value, prompt: Text("Paste \(request.name)").foregroundStyle(Theme.onNeedsMuted))
                    } else {
                        SecureField("", text: $value, prompt: Text("Paste \(request.name)").foregroundStyle(Theme.onNeedsMuted))
                    }
                }
                .font(.callout.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textContentType(.password)
                .focused($focused)
                .submitLabel(.done)
                .onSubmit { if !trimmed.isEmpty { send(trimmed) } }
                Button {
                    if let s = UIPasteboard.general.string { value = s.trimmingCharacters(in: .whitespacesAndNewlines) }
                } label: {
                    Image(systemName: "doc.on.clipboard")
                }
                .accessibilityLabel("Paste")
                Button { reveal.toggle() } label: {
                    Image(systemName: reveal ? "eye.slash" : "eye")
                }
                .accessibilityLabel(reveal ? "Hide" : "Show")
            }
            .foregroundStyle(Theme.onNeeds)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(focused ? Theme.onNeeds : Theme.onNeedsLine, lineWidth: 1.5))
            .motion(Motion.quick, value: focused)
            if let failure {
                Label(failure, systemImage: "exclamationmark.triangle").font(.footnote.weight(.semibold)).foregroundStyle(Theme.onNeeds)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
            Label("Goes straight into the file. The agent never sees it.", systemImage: "lock.fill")
                .font(.caption).foregroundStyle(Theme.onNeedsMuted)
            HStack(spacing: 8) {
                Button("Cancel") { send(nil) }
                    .buttonStyle(AskButtonStyle(primary: false, height: 34))
                Spacer()
                if saving { ProgressView().transition(.opacity) }
                Button("Save") { send(trimmed) }
                    .buttonStyle(AskButtonStyle(primary: true, height: 34))
                    .disabled(trimmed.isEmpty)
            }
        }
        .disabled(saving)
        .opacity(saving ? 0.7 : 1)
        .askBlock()
        .motion(value: saving)
        .motion(value: failure)
        .onDisappear { value = "" }
    }

    private func send(_ v: String?) {
        failure = nil
        focused = false
        Task {
            if let err = await store.answerSecret(request, value: v) { failure = err } else { value = ""; reveal = false }
        }
    }
}

private struct SecretFileCard: View {
    @Environment(MobileStore.self) private var store
    let request: SecretRequest
    @State private var picking = false
    @State private var file: (name: String, data: Data)?
    @State private var failure: String?

    private var saving: Bool { store.savingSecrets.contains(request.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                SecretNameChip(name: request.name)
                AskChip(text: request.acceptLabel, systemImage: "doc")
                if request.replaces { AskChip(text: "replaces") }
            }
            Text(SecretLinks.attributed(request.why, markdown: false)).font(.subheadline).foregroundStyle(Theme.onNeedsMuted)
                .tint(Theme.onNeeds)
                .fixedSize(horizontal: false, vertical: true)
            if !request.howTo.isEmpty { SecretHowToBox(markdown: request.howTo) }
            Label(request.target, systemImage: "folder")
                .font(.caption.monospaced()).foregroundStyle(Theme.onNeedsMuted)
                .lineLimit(1).truncationMode(.middle)
            Button { picking = true } label: {
                HStack(spacing: 10) {
                    Image(systemName: file == nil ? "folder.badge.plus" : "doc.fill").font(.title3).foregroundStyle(Theme.onNeeds)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(file?.name ?? "Choose from Files").font(.callout.weight(.medium)).foregroundStyle(Theme.onNeeds)
                            .lineLimit(1).truncationMode(.middle)
                        Text(file.map { SecretRequest.sizeText($0.data.count) } ?? "\(request.acceptLabel), up to \(SecretRequest.sizeText(request.maxBytes))")
                            .font(.caption).foregroundStyle(Theme.onNeedsMuted)
                    }
                    Spacer(minLength: 0)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(failure != nil || file != nil ? Theme.onNeeds : Theme.onNeedsLine,
                                                                         style: StrokeStyle(lineWidth: failure != nil ? 1.5 : 1, dash: file == nil ? [5, 3] : [])))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(file == nil ? "Choose a file from Files" : "Replace the chosen file")
            if let failure {
                Label(failure, systemImage: "exclamationmark.triangle").font(.footnote.weight(.semibold)).foregroundStyle(Theme.onNeeds)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
            Label("Stored on the server, mode 600. The agent only gets the path.", systemImage: "lock.fill")
                .font(.caption).foregroundStyle(Theme.onNeedsMuted)
            HStack(spacing: 8) {
                Button("Cancel") { cancel() }
                    .buttonStyle(AskButtonStyle(primary: false, height: 34))
                Spacer()
                if saving { ProgressView().transition(.opacity) }
                Button("Upload") { upload() }
                    .buttonStyle(AskButtonStyle(primary: true, height: 34))
                    .disabled(file == nil)
            }
        }
        .disabled(saving)
        .opacity(saving ? 0.7 : 1)
        .askBlock()
        .motion(value: saving)
        .motion(value: failure)
        .motion(value: file?.name)
        .onDisappear { file = nil }
        .fileImporter(isPresented: $picking, allowedContentTypes: allowedTypes, allowsMultipleSelection: false) { result in
            guard case .success(let urls) = result, let url = urls.first else { return }
            attach(url)
        }
    }

    private var allowedTypes: [UTType] {
        let types = request.accept.compactMap { UTType(filenameExtension: String($0.dropFirst())) }
        return types.count == request.accept.count && !types.isEmpty ? types : [.data]
    }

    private func attach(_ url: URL) {
        failure = nil
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        if let why = request.problem(filename: url.lastPathComponent, size: size) { file = nil; failure = why; return }
        guard let data = try? Data(contentsOf: url) else { file = nil; failure = "Couldn't read that file."; return }
        file = (url.lastPathComponent, data)
    }

    private func upload() {
        guard let f = file else { return }
        failure = nil
        Task {
            if let err = await store.answerSecretFile(request, filename: f.name, data: f.data) { failure = err } else { file = nil }
        }
    }

    private func cancel() {
        failure = nil
        Task { if let err = await store.answerSecret(request, value: nil) { failure = err } }
    }
}

/// `SecretRequest.howTo` on a phone card: numbered steps in an inset box, links open in the browser.
/// It folds: "How to get it" with a chevron is the box's head, closed to start with; a tap opens the steps.
struct SecretHowToBox: View {
    var markdown: String
    @State private var open = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        // Aqua: it sits inside the aqua block, so its text is `onNeeds` and its box a faint ink wash.
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text("How to get it").font(.subheadline.weight(.medium))
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.onNeeds)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("How to get it")
            .accessibilityValue(open ? "expanded" : "collapsed")
            if open {
                SecretHowToView(markdown: markdown, size: 14, color: Theme.onNeeds, faint: Theme.onNeedsMuted, accent: Theme.onNeeds)
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Theme.onNeeds.opacity(0.08)))
    }
}

/// The key name as a chip that shrinks to the card: a long name truncates in the middle instead of widening the card.
private struct SecretNameChip: View {
    let name: String
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "key.fill").font(.system(size: 11, weight: .semibold))
            Text(name).font(.caption.weight(.semibold)).lineLimit(1).truncationMode(.middle)
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 22)
        .foregroundStyle(Theme.onNeeds)
        .overlay(Capsule().strokeBorder(Theme.onNeedsLine, lineWidth: 1))
    }
}
