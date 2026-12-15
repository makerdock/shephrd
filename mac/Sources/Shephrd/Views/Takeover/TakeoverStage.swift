import AppKit
import SwiftUI

/// A taken-over Session's page: the terminal takes the whole width (no chat column, no details column laid out), and
/// the details column (todos, PRs, artifacts, agents, Workers) comes back as a panel floating over its trailing edge,
/// from the floating button or ⇧⌘\ (`LayoutPrefs.takeoverDetailOpen`). An overlay, not a reflow: the terminal's
/// columns and rows are the server's, so it never re-wraps when the panel comes and goes.
///
/// Motion: the panel slides and fades in at the app's panel pace (`Motion.page`), the scrim fades with it, and the button
/// rides the panel's leading edge (it is a handle, not a second control) while its fill cross-fades (`Motion.quick`).
struct TakeoverStage<Detail: View>: View {
    var session: TakeoverSession
    var open: Bool
    /// Open Needs-you cards for this Session: a dot on the button, the one reason to look away from the terminal.
    var needsYou: Bool
    var total: CGFloat
    var onExit: () -> Void
    var onToggle: () -> Void
    @ViewBuilder var detail: Detail

    /// The button sits under the `TakeoverBar`, 12 pt from the trailing edge; its 34 pt circle clears the terminal text.
    private static var barHeight: CGFloat { 12 + 44 }
    private static var buttonTop: CGFloat { barHeight }

    var body: some View {
        let width = ChatDetailLayout.detailWidth(stored: 0, total: total)
        ZStack(alignment: .topTrailing) {
            TakeoverView(session: session, onExit: onExit)
                .padding(12)
            if open {
                // Not a modal: a faint scrim says "this is over the terminal", and a click on it puts the panel away.
                Color.black.opacity(0.14)
                    .contentShape(Rectangle())
                    .onTapGesture(perform: onToggle)
                    // It starts under the bar too, drawing and clicks both: over it, Release and ✕ only closed the panel.
                    .padding(.top, Self.barHeight)
                    .transition(.opacity)
                    .accessibilityHidden(true)
                HStack(spacing: 0) {
                    Rectangle().fill(Theme.line).frame(width: 1)
                    detail.frame(width: width)
                }
                .frame(maxHeight: .infinity, alignment: .top)
                .background(Theme.canvas)
                // Under the bar, so Release and ✕ stay in reach while the panel is open.
                .padding(.top, Self.barHeight)
                .shadow(color: Color(hex: 0x000000, opacity: 0.24), radius: 18, x: -6)
                .motionTransition(Motion.panel(.trailing))
            }
            FloatingDetailButton(open: open, needsYou: needsYou, action: onToggle)
                .padding(.top, Self.buttonTop)
                .padding(.trailing, 24)
                .offset(x: open ? -(width + 0) : 0)
        }
        .motion(Motion.page, value: open)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
    }
}

/// The round button over the terminal that shows or hides the details column.
struct FloatingDetailButton: View {
    var open: Bool
    var needsYou: Bool
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "sidebar.right")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(open ? Theme.textStrong : Theme.text)
                .frame(width: 34, height: 34)
                .background(Circle().fill(.regularMaterial))
                .background(Circle().fill(open || hovering ? Theme.ink3 : Color.clear))
                .overlay(Circle().strokeBorder(Theme.line))
                .overlay(alignment: .topTrailing) {
                    if needsYou && !open {
                        Circle().fill(Theme.accent).frame(width: 9, height: 9)
                            .overlay(Circle().strokeBorder(Theme.page, lineWidth: 1.5))
                            .offset(x: 1, y: -1)
                            .transition(.scale.combined(with: .opacity))
                    }
                }
                .shadow(color: Color(hex: 0x000000, opacity: 0.22), radius: 8, y: 2)
                .contentShape(Circle())
        }
        .buttonStyle(FloatingPressStyle())
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: open)
        .motion(Motion.quick, value: hovering)
        .motion(Motion.quick, value: needsYou)
        .help(open ? "Hide details (⇧⌘\\)" : "Show details (⇧⌘\\)")
        .accessibilityLabel(open ? "Hide details" : "Show details")
        .accessibilityHint(needsYou ? "This Session needs you" : "")
    }
}

/// Presses in to 96 % while held, back at the quick pace.
private struct FloatingPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}
