import SwiftUI

/// The chat's "jump to the newest message" control on the Mac, as on the phone (mobile/Sources/ScrollToBottom.swift):
/// a round ↓ over the bottom right of the transcript, shown only while you've scrolled up, with a count of the messages
/// that arrived since. When the transcript is at its end comes from `ScrollBottomState` (Components/ScrollBottom.swift,
/// shared with the phone).
struct JumpToBottomButton: View {
    /// Messages that came in while scrolled up; 0 hides the badge.
    let newCount: Int
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.down")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.textStrong)
                .frame(width: 32, height: 32)
                .background(Circle().fill(hovering ? Color(hex: 0x2A2A2E) : Color(hex: 0x1E1E21)))
                .overlay(Circle().strokeBorder(Theme.line))
                .shadow(color: .black.opacity(0.3), radius: 6, y: 2)
                .overlay(alignment: .topTrailing) {
                    if newCount > 0 {
                        Text(newCount > 99 ? "99+" : "\(newCount)")
                            .font(.system(size: 10, weight: .bold).monospacedDigit())
                            .foregroundStyle(Theme.page)
                            .padding(.horizontal, 4)
                            .frame(minWidth: 16, minHeight: 16)
                            .background(Capsule().fill(Theme.warning))
                            .offset(x: 5, y: -5)
                    }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help(newCount > 0 ? "Jump to the newest message (\(newCount) new)" : "Jump to the newest message")
        .accessibilityLabel(newCount > 0 ? "Jump to the newest message, \(newCount) new" : "Jump to the newest message")
        .transition(.scale(scale: 0.6).combined(with: .opacity))
    }
}
