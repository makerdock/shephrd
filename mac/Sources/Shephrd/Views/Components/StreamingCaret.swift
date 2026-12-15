import SwiftUI

/// The marker after a reply that is still arriving (`ChatMessage.streaming`): a small steady dot, gone the moment the
/// finished message replaces the draft. It does not blink or pulse: a repeating animation re-ran the layout on every
/// frame and drew the eye away from the text. Pure SwiftUI, shared with the iPhone.
struct StreamingCaret: View {
    var body: some View {
        Circle()
            .fill(Color.primary.opacity(0.4))
            .frame(width: 6, height: 6)
            .frame(height: 15)
            .accessibilityLabel("Reply in progress")
    }
}
