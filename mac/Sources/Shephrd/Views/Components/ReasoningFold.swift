import SwiftUI

/// The model's reasoning (`ChatMessage.reasoning`), as eve's own chat folds it: "Thinking…" and open while it streams,
/// "Reasoning" and closed once it is whole. Pure SwiftUI, shared with the iPhone.
struct ReasoningFold: View {
    let text: String
    let streaming: Bool
    /// Its message's id: the chat keeps whether you opened it (`ChatFolds`).
    var id: String? = nil
    var fold = FoldChoice()

    private var open: Bool { fold.isOpen(id, default: streaming) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { fold.set(id, open: !open) } label: {
                HStack(spacing: 6) {
                    Text(streaming ? "Thinking…" : "Reasoning").font(.system(size: 13)).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Hides the reasoning" : "Shows the reasoning")
            if open {
                Text(text).font(.system(size: 13)).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 12)
                    // Reasoning grows token by token: its height never animates, so a bottom-pinned chat doesn't chase it.
                    .transaction(value: text) { $0.animation = nil }
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
