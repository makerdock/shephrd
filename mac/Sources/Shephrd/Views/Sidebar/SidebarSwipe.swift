import CoreGraphics
import Observation

/// The live drag of a sidebar swipe, in points (+ = toward the left tab), 0 at rest. Its own observable, owned by
/// `SidebarTabs`, so a drag tick re-evaluates only the views that draw the drag (the pager's track and the switcher's
/// highlight), never the pages or the window. Tests pass their own to drive a drag without trackpad events.
@MainActor
@Observable
final class SidebarSwipe {
    /// What the pager draws: the drag, damped past either end (`SidebarSwipeTracker.resisted`).
    var offset: CGFloat = 0
    /// The fingers' total movement since the swipe began, undamped.
    @ObservationIgnored var raw: CGFloat = 0

    init() {}
}
