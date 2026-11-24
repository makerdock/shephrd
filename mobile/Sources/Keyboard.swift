import SwiftUI
import UIKit

/// Keyboard helpers shared by every screen with a text field (chat composer, pairing form, "+" sheet).
///
/// SwiftUI moves a focused field above the keyboard on its own only once the scroll view has shrunk, and that happens
/// during the keyboard's animation: a `scrollTo` sent when focus changes lands against the old, taller frame. So the
/// scroll is sent twice: when focus moves (for a field change while the keyboard is already up) and again when the
/// keyboard has finished appearing (`keyboardDidShow`), when the visible region is final.
extension View {
    /// While `target` is non-nil, keeps that row of the enclosing `ScrollViewReader` in view.
    func keepsVisible<ID: Hashable>(_ target: ID?, in proxy: ScrollViewProxy, anchor: UnitPoint = .center) -> some View {
        modifier(KeepsVisible(target: target, proxy: proxy, anchor: anchor))
    }
}

private struct KeepsVisible<ID: Hashable>: ViewModifier {
    let target: ID?
    let proxy: ScrollViewProxy
    let anchor: UnitPoint

    func body(content: Content) -> some View {
        content
            .onChange(of: target) { _, id in scroll(to: id) }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in scroll(to: target) }
    }

    private func scroll(to id: ID?) {
        guard let id else { return }
        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(id, anchor: anchor) }
    }
}
