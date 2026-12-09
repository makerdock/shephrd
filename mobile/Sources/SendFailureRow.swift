import SwiftUI

/// A failed send, above the field it came from (the chat composer, "Jot an idea…"): the words are already back in the
/// field (`ComposerSend.restored`), so this is one small line with the reason, Retry and ×. Retry is hidden while the
/// field can't send (an image still uploading).
struct SendFailureRow: View {
    let message: String
    var retry: (() -> Void)?
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(Theme.destructive)
                .accessibilityHidden(true)
            Text("Not sent · \(message)")
                .font(Theme.text(.footnote))
                .foregroundStyle(Theme.text2)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let retry {
                Button("Retry", action: retry)
                    .font(Theme.text(.footnote, .semibold))
                    .tint(Theme.text)
            }
            Button("Dismiss", systemImage: "xmark", action: dismiss)
                .labelStyle(.iconOnly)
                .font(Theme.text(.footnote, .semibold))
                .foregroundStyle(Theme.text3)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }
}

/// Under a sent message that never came back in the chat (`PendingSend.failed`, after `MobileStore.confirmTimeout`):
/// Retry sends it again under the same id (the Mac doesn't take it twice), Dismiss drops the bubble.
struct PendingFailedRow: View {
    let retry: () -> Void
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Spacer(minLength: 0)
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(Theme.destructive)
                .accessibilityHidden(true)
            Text("Not delivered")
                .font(Theme.text(.footnote))
                .foregroundStyle(Theme.text2)
            Button("Retry", action: retry)
                .font(Theme.text(.footnote, .semibold))
                .tint(Theme.text)
            Button("Dismiss", action: dismiss)
                .font(Theme.text(.footnote, .semibold))
                .foregroundStyle(Theme.text3)
        }
        .accessibilityElement(children: .contain)
    }
}
