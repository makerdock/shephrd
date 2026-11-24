import SwiftUI
import UIKit

/// An agent's `request_secret` on the phone (`AttentionItem.secret`), as the Mac's `SecretRequestView`: the key name,
/// why, the env file, a secure paste field with a show/hide eye and a Paste button, Save and Cancel. Save sends the value
/// once through `MobileStore.answerSecret` (`POST /api/secrets/:id/answer`, on the LAN allowlist); the Mac writes it into
/// the file and the agent only hears that it was saved. The value lives in this view's state until then.
struct SecretRequestCard: View {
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
                Pill(text: request.name, color: Theme.needs, systemImage: "key.fill")
                if request.replaces { Pill(text: "replaces", color: .secondary) }
            }
            Text(request.why).font(.subheadline).foregroundStyle(Theme.text2)
                .fixedSize(horizontal: false, vertical: true)
            Label(request.target, systemImage: "doc.text")
                .font(.caption.monospaced()).foregroundStyle(Theme.text3)
                .lineLimit(1).truncationMode(.middle)
            HStack(spacing: 10) {
                Group {
                    if reveal {
                        TextField("Paste \(request.name)", text: $value)
                    } else {
                        SecureField("Paste \(request.name)", text: $value)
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
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface2))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(focused ? Theme.accent.opacity(0.6) : Theme.line))
            if let failure {
                Label(failure, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Theme.destructive)
            }
            Label("Goes straight into the file. The agent never sees it.", systemImage: "lock.fill")
                .font(.caption).foregroundStyle(Theme.text3)
            HStack(spacing: 8) {
                Button("Cancel") { send(nil) }
                    .buttonStyle(CapsuleButtonStyle(filled: false, height: 34))
                Spacer()
                if saving { ProgressView() }
                Button("Save") { send(trimmed) }
                    .buttonStyle(CapsuleButtonStyle(filled: true, height: 34))
                    .disabled(trimmed.isEmpty)
            }
        }
        .disabled(saving)
        .opacity(saving ? 0.7 : 1)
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
