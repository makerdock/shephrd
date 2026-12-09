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
                .frame(width: 34, height: 34)
                // Aqua redesign: paper with a hairline that turns ink on hover (it was two fixed dark greys); it floats
                // over the transcript, so it keeps a faint shadow.
                .background(Circle().fill(hovering ? Theme.canvas : Theme.page))
                .overlay(Circle().strokeBorder(hovering ? Theme.ink : Theme.line))
                .shadow(color: Color(hex: 0x000000, opacity: 0.12), radius: 6, y: 2)
                .overlay(alignment: .topTrailing) {
                    if newCount > 0 {
                        // New messages wait on you: the aqua count badge (the mocks' `.pill`).
                        Text(newCount > 99 ? "99+" : "\(newCount)")
                            .font(.system(size: 10, weight: .bold).monospacedDigit())
                            .foregroundStyle(Theme.onField)
                            .contentTransition(.numericText())
                            .padding(.horizontal, 5)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(Capsule().fill(Theme.field))
                            .offset(x: 6, y: -6)
                            .motionTransition(Motion.overlay)
                    }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: hovering)
        .motion(Motion.quick, value: newCount)
        .help(newCount > 0 ? "Jump to the newest message (\(newCount) new)" : "Jump to the newest message")
        .accessibilityLabel(newCount > 0 ? "Jump to the newest message, \(newCount) new" : "Jump to the newest message")
        .motionTransition(Motion.overlay)
    }
}
