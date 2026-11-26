import SwiftUI
import UIKit

/// A one-finger drag that only begins in one direction (`DragDirection`), for gestures that live on content inside a
/// scroll view or pager: swipe a full-screen viewer down to close it (`FullScreenViewer`). (Swipe a chat message right
/// to reply used it too, until that gesture was removed.)
///
/// On iOS 18 and later it is a UIKit pan (`UIGestureRecognizerRepresentable`) whose `gestureRecognizerShouldBegin`
/// refuses any other direction, so those drags stay with the scroll view. A SwiftUI `DragGesture` there, even as a
/// `simultaneousGesture`, kept the chat's `ScrollView` from scrolling at all when the drag started on a message, and the
/// viewer's pages from paging. iOS 17 had no such problem and keeps the `DragGesture`.
enum DragDirection {
    case right, down

    /// Whether a drag moving at `v` (points per second) goes this way: mostly along it, not across.
    func matches(_ v: CGPoint) -> Bool {
        switch self {
        case .right: return v.x > 0 && v.x > abs(v.y) * 1.5
        case .down: return v.y > 0 && v.y > abs(v.x) * 1.2
        }
    }

    /// The same test for a SwiftUI drag's first move.
    func matches(_ t: CGSize) -> Bool { matches(CGPoint(x: t.width, y: t.height)) }
}

/// What a directional drag reports: the translation while it moves (window points), and at the end the translation
/// and where a flick at the end speed would come to rest (SwiftUI's `predictedEndTranslation`).
struct DirectionalDrag {
    var changed: (CGSize) -> Void
    var ended: (_ translation: CGSize, _ predicted: CGSize) -> Void
}

extension View {
    /// `drag` while a one-finger drag that started going `direction` moves; nothing for any other drag.
    @ViewBuilder
    func directionalPan(_ direction: DragDirection, enabled: Bool = true, _ drag: DirectionalDrag) -> some View {
        if !enabled {
            self
        } else if #available(iOS 18.0, *) {
            gesture(DirectionalPanRecognizer(direction: direction, drag: drag))
        } else {
            simultaneousGesture(DragGesture(minimumDistance: 10, coordinateSpace: .global)
                .onChanged { v in drag.changed(v.translation) }
                .onEnded { v in drag.ended(v.translation, v.predictedEndTranslation) })
        }
    }
}

@available(iOS 18.0, *)
private struct DirectionalPanRecognizer: UIGestureRecognizerRepresentable {
    let direction: DragDirection
    let drag: DirectionalDrag

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator(direction: direction) }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let g = UIPanGestureRecognizer()
        g.maximumNumberOfTouches = 1
        g.delegate = context.coordinator
        return g
    }

    func updateUIGestureRecognizer(_ g: UIPanGestureRecognizer, context: Context) {
        context.coordinator.direction = direction
    }

    func handleUIGestureRecognizerAction(_ g: UIPanGestureRecognizer, context: Context) {
        let t = g.translation(in: nil)
        let size = CGSize(width: t.x, height: t.y)
        switch g.state {
        case .began, .changed: drag.changed(size)
        case .ended, .cancelled, .failed:
            // As SwiftUI's `predictedEndTranslation`: about a quarter second more at the end speed.
            let v = g.velocity(in: nil)
            drag.ended(size, CGSize(width: t.x + v.x * 0.25, height: t.y + v.y * 0.25))
        default: break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var direction: DragDirection
        init(direction: DragDirection) { self.direction = direction }

        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let pan = g as? UIPanGestureRecognizer else { return true }
            return direction.matches(pan.velocity(in: nil))
        }

        /// Alongside a scroll view's pan that moves across this direction (the chat scrolling under a reply swipe has
        /// nothing to scroll sideways). Not alongside one that moves along it: see the next.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            !movesAlong(other)
        }

        /// A pan that scrolls the same way (the project pager under a reply swipe) waits for this one to fail, which
        /// it does on the drag's first move unless that move goes this way: a reply swipe never pages the projects.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            movesAlong(other)
        }

        private func movesAlong(_ other: UIGestureRecognizer) -> Bool {
            guard let s = other.view as? UIScrollView, other === s.panGestureRecognizer else { return false }
            switch direction {
            case .right: return s.contentSize.width > s.bounds.width + 1
            // The viewer's swipe-down sits over a sideways pager only: nothing scrolls down along with it.
            case .down: return false
            }
        }
    }
}
