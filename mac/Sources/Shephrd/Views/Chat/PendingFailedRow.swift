import SwiftUI

/// Under a message you sent to the Workspace agent that never came back in its chat (`AppStore.pendingFailed`, after
/// `AppStore.confirmTimeout`): Retry sends it again under the same id (the server doesn't take it twice), Dismiss drops
/// the bubble. Draws nothing while the message is still just pending.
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
                Text("Not delivered")
                    .foregroundStyle(Theme.text)
                Button("Retry") { store.retryPending(messageId, paneId: paneId) }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.accent)
                Button("Dismiss") { store.dismissPending(messageId, paneId: paneId) }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.textFaint)
            }
            .font(Theme.font(12, .medium))
            .accessibilityElement(children: .contain)
        }
    }
}
