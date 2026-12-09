import SwiftUI

/// The iPhone app's motion, in one place (Aqua redesign; the same curve and names as the Mac's `Theme/Motion.swift`). Every state change, view switch and redirect animates through
/// these, so the whole app moves the same way: one easing curve, three durations, a few named transitions.
/// With Reduce Motion on, movement is dropped and only a short fade is left (`Motion.reduced`).
enum Motion {
    /// The curve of the mocks (`--ease: cubic-bezier(0.2, 0.9, 0.2, 1)`): fast out, long soft landing.
    static func ease(_ duration: Double) -> Animation { .timingCurve(0.2, 0.9, 0.2, 1, duration: duration) }

    /// Hover, press, a toggle, a badge count: small things.
    static let quick = ease(0.16)
    /// A row or card appearing, a section opening, a control changing state.
    static let standard = ease(0.28)
    /// A page or tab swap, a panel sliding, a sheet: big things move slower.
    static let page = ease(0.38)
    /// The only animation left with Reduce Motion on.
    static let reduced = Animation.easeOut(duration: 0.12)

    /// A page replaced by another (Workspace, tab, Overview, idea, Machines, a redirect): the new one fades up 8 pt.
    static let pageSwap = AnyTransition.asymmetric(
        insertion: .opacity.combined(with: .offset(y: 8)),
        removal: .opacity
    )
    /// A row, card or banner entering or leaving a list.
    static let item = AnyTransition.opacity.combined(with: .scale(scale: 0.98, anchor: .top))
    /// A floating layer over the window (the ⌘K palette, a toast, an overlay): fades and settles from slightly small.
    static let overlay = AnyTransition.opacity.combined(with: .scale(scale: 0.97))
    /// A panel from a window edge.
    static func panel(_ edge: Edge) -> AnyTransition { .move(edge: edge).combined(with: .opacity) }
}

/// `value` changes animate with `animation`, or with a short fade when Reduce Motion is on.
private struct MotionModifier<V: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var animation: Animation
    var value: V

    func body(content: Content) -> some View {
        content.animation(reduceMotion ? Motion.reduced : animation, value: value)
    }
}

/// A transition that is only a fade with Reduce Motion on.
private struct MotionTransition: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var transition: AnyTransition

    func body(content: Content) -> some View {
        content.transition(reduceMotion ? .opacity : transition)
    }
}

extension View {
    /// Animate changes of `value` with one of `Motion`'s animations (default `standard`); honours Reduce Motion.
    func motion<V: Equatable>(_ animation: Animation = Motion.standard, value: V) -> some View {
        modifier(MotionModifier(animation: animation, value: value))
    }

    /// One of `Motion`'s transitions (`pageSwap`, `item`, `overlay`, `panel`); a plain fade with Reduce Motion on.
    func motionTransition(_ transition: AnyTransition) -> some View {
        modifier(MotionTransition(transition: transition))
    }
}
