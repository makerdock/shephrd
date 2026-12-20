import SwiftUI

/// Under a message you sent that did not arrive (`AppStore.pendingFailed`). It says which of the two it is:
/// - "Not sent: <why>": the request failed (the server was restarting or unreachable); `pendingReason` is why. It goes
///   again by itself once (`AppStore.retryFailedPending`) when the server is back.
/// - "Sent, but not in the chat yet": the server said ok and the chat never showed it (after `AppStore.confirmTimeout`).
/// Retry sends it again under the same id (the server doesn't take it twice), Dismiss drops the bubble. Draws nothing
/// while the message is still just pending.
struct PendingFailedRow: View {
    @Environment(AppStore.self) private var store
    let messageId: String
    let paneId: String

    var body: some View {
        if store.pendingFailed.contains(messageId) {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(Theme.destructive)
                    .accessibilityHidden(true)
                Text(Self.title(reason: store.pendingReason[messageId]))
                    .foregroundStyle(Theme.text)
                    .lineLimit(2)
                Button("Retry") { store.retryPending(messageId, paneId: paneId) }
                    .buttonStyle(ChatButtonStyle(kind: .outline, size: 12, horizontal: 11, vertical: 4))
                // A canvas the server refuses (deleted, a version pruned, too many layers) must not make the words unsendable.
                if !(store.pendingChips[messageId] ?? []).isEmpty {
                    Button("Send without canvases") { store.retryWithoutChips(messageId, paneId: paneId) }
                        .buttonStyle(ChatButtonStyle(kind: .outline, size: 12, horizontal: 11, vertical: 4))
                }
                Button("Dismiss") { store.dismissPending(messageId, paneId: paneId) }
                    .buttonStyle(ChatButtonStyle(kind: .quiet, size: 12, horizontal: 9, vertical: 4))
            }
            .font(Theme.font(12, .medium))
            .accessibilityElement(children: .contain)
            .motionTransition(Motion.item)
        }
    }

    /// What the row says: the send failed (with the reason), or it was sent and just never showed up.
    static func title(reason: String?) -> String {
        guard let reason, !reason.isEmpty else { return "Sent, but not in the chat yet" }
        return "Not sent: \(reason)"
    }
}
