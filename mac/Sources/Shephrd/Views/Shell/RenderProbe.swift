import Foundation

/// Counts body evaluations of the views that name themselves here, for `ShellPerfTests`: toggling the sidebar's
/// hover-peek or dragging the side chat's width must not re-evaluate the page between the panels; `IdleSettlesTests`: an
/// idle window, or a relayout, must not rebuild the Workspace header's buttons. Off (one bool check per body) unless a
/// test turns it on.
@MainActor
enum RenderProbe {
    static var enabled = false
    private(set) static var counts: [String: Int] = [:]

    static func hit(_ key: String) {
        if HangWatchdog.isEnabled { HangWatchdog.lastView = key }
        guard enabled else { return }
        counts[key, default: 0] += 1
    }

    static func reset() { counts = [:] }
}
