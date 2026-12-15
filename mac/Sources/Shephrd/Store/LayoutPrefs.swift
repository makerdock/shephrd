import Foundation
import Observation
import SwiftUI

/// The window shell's layout: whether the floating sidebar is collapsed, whether the right side-chat panel is open, and
/// its width. Kept in `UserDefaults` under `layout.shell.*`, so all three survive a relaunch. Also whether the pages'
/// floating Needs-you bar (`NeedsYouDock`: the Workspace agent tab and the Overview) is collapsed to its pill (#177).
///
/// One instance per window, made by `ShephrdApp` and put in the environment (`.environment(layout)`); views read it
/// with `@Environment(LayoutPrefs.self)`, the View menu's commands call it directly. It is not part of `AppStore`: it
/// is window chrome, not fleet state. An off-screen render passes a scratch `UserDefaults` so it never writes the app's.
@MainActor
@Observable
final class LayoutPrefs {
    /// The side chat's width never goes outside this, dragged or stored.
    static let sideChatRange: ClosedRange<CGFloat> = 300...560
    static let defaultSideChatWidth: CGFloat = 380

    static let collapsedKey = "layout.shell.sidebarCollapsed"
    static let sideChatOpenKey = "layout.shell.sideChatOpen"
    static let sideChatWidthKey = "layout.shell.sideChatWidth"
    static let needsYouCollapsedKey = "layout.shell.needsYouCollapsed"
    static let takeoverDetailKey = "layout.shell.takeoverDetailOpen"

    var sidebarCollapsed: Bool {
        didSet { defaults.set(sidebarCollapsed, forKey: Self.collapsedKey) }
    }
    var sideChatOpen: Bool {
        didSet { defaults.set(sideChatOpen, forKey: Self.sideChatOpenKey) }
    }
    /// Always within `sideChatRange`. Set it once a drag ends, not on every tick (each set is a `UserDefaults` write).
    var sideChatWidth: CGFloat {
        didSet {
            let clamped = Self.clampWidth(sideChatWidth)
            if clamped != sideChatWidth { sideChatWidth = clamped; return }
            defaults.set(Double(sideChatWidth), forKey: Self.sideChatWidthKey)
        }
    }

    /// The Needs-you bar is a pill (expanded by default, as the old right column was shown by default).
    var needsYouCollapsed: Bool {
        didSet { defaults.set(needsYouCollapsed, forKey: Self.needsYouCollapsedKey) }
    }

    /// A taken-over Session's terminal fills the page; its details column (todos, PRs, artifacts, agents) comes back
    /// over it when this is on. Closed by default, and kept apart from `layout.project.detailHidden` so it never
    /// changes the chat layout.
    var takeoverDetailOpen: Bool {
        didSet { defaults.set(takeoverDetailOpen, forKey: Self.takeoverDetailKey) }
    }

    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        sidebarCollapsed = defaults.bool(forKey: Self.collapsedKey)
        sideChatOpen = defaults.bool(forKey: Self.sideChatOpenKey)
        needsYouCollapsed = defaults.bool(forKey: Self.needsYouCollapsedKey)
        takeoverDetailOpen = defaults.bool(forKey: Self.takeoverDetailKey)
        let stored = defaults.double(forKey: Self.sideChatWidthKey)
        sideChatWidth = stored > 0 ? Self.clampWidth(CGFloat(stored)) : Self.defaultSideChatWidth
    }

    static func clampWidth(_ w: CGFloat) -> CGFloat {
        min(max(w, sideChatRange.lowerBound), sideChatRange.upperBound)
    }

    /// The shell's open/close animation: the page between the panels reflows with it.
    /// (Aqua redesign: the app's one curve, `Motion.standard`; it was `.easeOut(duration: 0.2)`. Not `Motion.page`:
    /// a panel should be back within the 0.35 s `SideChatMountTests` allows a toggle.)
    static let animation: Animation = Motion.standard

    func toggleSidebar() { withAnimation(Self.animation) { sidebarCollapsed.toggle() } }
    func toggleSideChat() { withAnimation(Self.animation) { sideChatOpen.toggle() } }
    /// Opens the side chat (a no-op when it is open), e.g. from a link or a command that wants it on screen.
    func showSideChat() {
        guard !sideChatOpen else { return }
        withAnimation(Self.animation) { sideChatOpen = true }
    }

    func toggleTakeoverDetail() { withAnimation(Self.animation) { takeoverDetailOpen.toggle() } }

    func toggleNeedsYou() { withAnimation(Self.animation) { needsYouCollapsed.toggle() } }
    /// Expands the Needs-you bar (a no-op when it is expanded): the header's "K need you" and a notification click.
    func showNeedsYou() {
        guard needsYouCollapsed else { return }
        withAnimation(Self.animation) { needsYouCollapsed = false }
    }
}
