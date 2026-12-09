import SwiftUI

/// The model's reasoning (`ChatMessage.reasoning`), as eve's own chat folds it: "Thinking…" and open while it streams,
/// "Reasoning" and closed once it is whole. Pure SwiftUI, shared with the iPhone.
struct ReasoningFold: View {
    let text: String
    let streaming: Bool
    @State private var toggled = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    private var open: Bool { streaming != toggled }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { toggled.toggle() } label: {
                HStack(spacing: 6) {
                    Text(streaming ? "Thinking…" : "Reasoning").font(.system(size: 13)).foregroundStyle(.secondary)
                        .opacity(streaming && !reduceMotion && dim ? 0.45 : 1)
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
                    .padding(.leading, 10)
                    .overlay(alignment: .leading) { Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 1) }
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(reduceMotion || !streaming ? nil : .easeInOut(duration: 0.8).repeatForever(autoreverses: true), value: dim)
        .onAppear { dim = true }
    }
}
