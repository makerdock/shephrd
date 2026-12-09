import SwiftUI

/// The block caret after a reply that is still arriving (`ChatMessage.streaming`), as eve's own chat shows one: it pulses
/// while text grows and is gone the moment the finished message replaces the draft. Pure SwiftUI, shared with the iPhone.
struct StreamingCaret: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dim = false

    var body: some View {
        RoundedRectangle(cornerRadius: 1.5)
            .fill(Color.primary.opacity(0.55))
            .frame(width: 7, height: 15)
            .opacity(reduceMotion || !dim ? 1 : 0.25)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.55).repeatForever(autoreverses: true), value: dim)
            .onAppear { dim = true }
            .accessibilityLabel("Reply in progress")
    }
}
