import CoreGraphics

/// The sidebar's two-finger swipe, as a pure state machine over trackpad scroll events (`SidebarSwipeCatcher` feeds it):
/// a gesture that starts mostly horizontal is claimed (it pages the tabs, and the scroll view underneath never sees
/// it), one that starts mostly vertical is left alone for its whole length (it scrolls the list). The momentum events
/// after a claimed gesture are swallowed too, so a flick doesn't scroll the list once the fingers lift.
struct SidebarSwipeTracker: Equatable {
    enum Phase: Equatable { case idle, deciding, claimed, rejected }

    /// What the caller does with the event it just fed in.
    enum Action: Equatable {
        /// Pass the event on (a vertical scroll, a mouse wheel, nothing decided yet).
        case pass
        /// The swipe was just claimed: start following the fingers, moved `dx` so far.
        case begin(dx: CGFloat)
        /// Moved by `dx` (points, + = fingers to the right).
        case move(dx: CGFloat)
        /// Fingers lifted: settle, `velocity` is the last tick's movement (points per event).
        case end(velocity: CGFloat)
        /// Swallow the event (momentum after a claimed swipe).
        case swallow
    }

    /// Movement before a gesture's axis is decided, and how much more horizontal than vertical it must be to page.
    static let slop: CGFloat = 6
    static let horizontalBias: CGFloat = 1.4

    private(set) var phase: Phase = .idle
    private var accumX: CGFloat = 0
    private var accumY: CGFloat = 0
    private var lastDX: CGFloat = 0
    /// The last gesture was claimed, so its momentum belongs to us.
    private var ownsMomentum = false

    /// One scroll event. `dx`/`dy` are finger movement in points (+x right, +y down), already corrected for natural
    /// scrolling. `began`/`ended` are the gesture's phase; `momentum` marks the inertia events after it.
    mutating func feed(dx: CGFloat, dy: CGFloat, began: Bool, ended: Bool, momentum: Bool) -> Action {
        if momentum { return ownsMomentum ? .swallow : .pass }
        if began {
            phase = .deciding
            accumX = 0; accumY = 0; lastDX = 0
            ownsMomentum = false
        }
        switch phase {
        case .idle, .rejected:
            if ended { phase = .idle }
            return .pass
        case .deciding:
            accumX += dx; accumY += dy
            if ended { phase = .idle; return .pass }
            if abs(accumX) >= Self.slop, abs(accumX) > abs(accumY) * Self.horizontalBias {
                phase = .claimed
                ownsMomentum = true
                lastDX = dx
                return .begin(dx: accumX)
            }
            if abs(accumY) >= Self.slop { phase = .rejected }
            return .pass
        case .claimed:
            if ended {
                phase = .idle
                return .end(velocity: dx != 0 ? dx : lastDX)
            }
            lastDX = dx
            return .move(dx: dx)
        }
    }

    /// Where a released swipe lands: `progress` is the drag in points (+ = toward the left tab), `width` one page.
    /// Past a quarter of a page, or flicked, it pages one tab that way; otherwise it springs back.
    static func settle(from tab: SidebarTab, offset: CGFloat, velocity: CGFloat, width: CGFloat) -> SidebarTab {
        let flick: CGFloat = 4
        let step: Int
        if offset <= -width * 0.25 || (velocity <= -flick && offset < 0) { step = 1 }
        else if offset >= width * 0.25 || (velocity >= flick && offset > 0) { step = -1 }
        else { step = 0 }
        return tab.neighbor(step) ?? tab
    }

    /// The drag past either end (no tab that way) is damped, so the edge reads as an edge.
    static func resisted(_ offset: CGFloat, on tab: SidebarTab) -> CGFloat {
        if offset > 0, tab.neighbor(-1) == nil { return offset * 0.25 }
        if offset < 0, tab.neighbor(1) == nil { return offset * 0.25 }
        return offset
    }
}
