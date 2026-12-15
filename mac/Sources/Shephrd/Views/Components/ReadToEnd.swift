import SwiftUI

// Shared with the iPhone app (mobile/project.yml compiles this file): the scrolling text of a confirmation that must be
// read to its end before it can be confirmed (a plan page's decision, in both apps). Plain SwiftUI, no AppKit or UIKit.

/// Whether the end has been on screen, from two measured positions (as `ScrollBottomState` does for the chat).
enum ReadToEndRule {
    static let space = "readToEnd"
    static let marker = "readToEnd.end"

    /// `endY`: the end marker's bottom edge in the scroll view's own space. Nothing measured yet is not the end.
    static func atEnd(endY: CGFloat?, viewport: CGFloat) -> Bool {
        guard let endY, viewport > 1 else { return false }
        return endY <= viewport + 2
    }
}

/// A vertical scroll view that sets `reached` once its end has been on screen, and never clears it. Text that fits is at
/// its end from the start. Until then a "More below" button floats over the bottom; it scrolls to the end, so a keyboard
/// or VoiceOver gets there too.
struct ReadToEnd<Content: View>: View {
    @Binding var reached: Bool
    private let content: () -> Content
    @State private var viewport: CGFloat = 0
    @State private var endY: CGFloat?
    @State private var moreBelow = false

    init(reached: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) {
        _reached = reached
        self.content = content
    }

    var body: some View {
        let atEnd = ReadToEndRule.atEnd(endY: endY, viewport: viewport)
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    content()
                    Color.clear.frame(height: 1)
                        .id(ReadToEndRule.marker)
                        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ReadToEndRule.space)).maxY } action: { endY = $0 }
                        .accessibilityHidden(true)
                }
            }
            .coordinateSpace(name: ReadToEndRule.space)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { viewport = $0 }
            .overlay(alignment: .bottom) {
                if moreBelow && !reached {
                    Button { withAnimation(Motion.standard) { proxy.scrollTo(ReadToEndRule.marker, anchor: .bottom) } } label: {
                        Label("More below", systemImage: "arrow.down")
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, 12).padding(.vertical, 7)
                            .background(.regularMaterial, in: Capsule())
                            .overlay(Capsule().strokeBorder(Color.primary.opacity(0.15)))
                            .padding(8)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Scrolls to the end, which you need to reach before you can confirm")
                }
            }
        }
        .task(id: atEnd) {
            // A moment, so a size that only passes by while the sheet opens doesn't count as read (or flash the button).
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            if atEnd { reached = true } else { moreBelow = true }
        }
    }
}
