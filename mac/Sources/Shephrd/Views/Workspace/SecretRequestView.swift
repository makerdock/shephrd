import AppKit
import SwiftUI

/// An agent's `request_secret` on its Needs-you card (`AttentionItem.secret`): who is asking, the key name, why, and the
/// env file it goes into, with a secure paste field (an eye to show it), Save and Cancel. Save sends the value once with
/// `POST /api/secrets/:id/answer`; the server writes it into the file and the agent only hears that it was saved. The
/// value lives in this view's state until then and is cleared on Save, Cancel and when the card goes.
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
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                PromptChip(text: request.name, system: "key.fill")
                if request.replaces { PromptChip(text: "replaces the current value") }
            }
            Text(request.why).font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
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
            HStack(spacing: 8) {
                Image(systemName: "lock.fill").font(.system(size: 9.5))
                Text("Goes straight into the file. The agent never sees it.").font(Theme.font(11))
                Spacer()
                if saving { Spinner(size: 11, color: Theme.text) }
                Button("Cancel") { send(nil) }
                    .buttonStyle(QuietButtonStyle(fill: .clear, foreground: Theme.text, size: 12, horizontal: 8, vertical: 3))
                Button("Save") { send(trimmed) }
                    .buttonStyle(QuietButtonStyle(fill: Theme.accent, foreground: .white, size: 12.5))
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
        .background(RoundedRectangle(cornerRadius: 7).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(focused ? Theme.accent.opacity(0.6) : Theme.line))
    }

    private func send(_ v: String?) {
        error = nil
        Task {
            let failed = await store.answerSecret(request, value: v)
            if let failed { error = failed } else { value = ""; reveal = false }
        }
    }
}
