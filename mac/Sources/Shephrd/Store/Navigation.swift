import AppKit

/// Keyboard navigation: ⌘↑/⌘↓ step through the sidebar's Workspaces, ⌘←/⌘→ through the current Workspace's tabs.
/// `adjacent` is the pure rule (unit-tested); the `AppStore` extension applies it to the store's own selection.
enum Navigation {
    /// The item `delta` steps from `current` in `items`, or nil when that would run past either end (no wrap).
    /// When `current` isn't in the list (nil, or an archived Workspace that is still open), stepping forward lands on
    /// the first item and stepping back on the last, so the keys always get you back into the list.
    static func adjacent<T: Equatable>(_ items: [T], from current: T?, by delta: Int) -> T? {
        guard !items.isEmpty, delta != 0 else { return nil }
        guard let current, let i = items.firstIndex(of: current) else {
            return delta > 0 ? items.first : items.last
        }
        let j = i + delta
        return items.indices.contains(j) ? items[j] : nil
    }

    /// The standard text-system command for a ⌘-arrow, used when the composer has text (or another field is being
    /// edited) and the key should keep its usual meaning (NSStandardKeyBindingResponding).
    enum Arrow {
        case up, down, left, right

        var textCommand: Selector {
            switch self {
            case .up: return #selector(NSResponder.moveToBeginningOfDocument(_:))
            case .down: return #selector(NSResponder.moveToEndOfDocument(_:))
            case .left: return #selector(NSResponder.moveToLeftEndOfLine(_:))
            case .right: return #selector(NSResponder.moveToRightEndOfLine(_:))
            }
        }

        var delta: Int { self == .up || self == .left ? -1 : 1 }
    }
}

extension AppStore {
    /// The sidebar's Workspaces list (Archived skipped), in sidebar order.
    var navigableWorkspaceIds: [String] { activeWorkspaces.map(\.id) }

    /// The top tab strip of the current Workspace: the Workspace agent tab, then one per Project.
    var navigableTabs: [TabSelection] {
        guard let ws = selectedWorkspace else { return [] }
        return [.workspaceAgent] + projects(in: ws).map { .project($0.id) } + (terminalOrder[ws.id] ?? []).map { .terminal($0) }
    }

    func adjacentWorkspace(_ delta: Int) -> String? {
        Navigation.adjacent(navigableWorkspaceIds, from: selectedWorkspace?.id, by: delta)
    }

    func adjacentTab(_ delta: Int) -> TabSelection? {
        Navigation.adjacent(navigableTabs, from: selectedTab, by: delta)
    }

    func stepWorkspace(_ delta: Int) {
        guard let id = adjacentWorkspace(delta) else { return }
        select(workspace: id)
        requestComposerFocus(force: true)
    }

    func stepTab(_ delta: Int) {
        guard let tab = adjacentTab(delta) else { return }
        select(tab: tab)
        requestComposerFocus(force: true)
    }

    /// ⌘-arrow: navigate when focus isn't in a text field or the composer is empty; otherwise keep the arrow's usual
    /// text meaning (start/end of line or text). ⌥⌘-arrow (`force`) always navigates.
    func navigate(_ arrow: Navigation.Arrow, force: Bool = false) {
        if !force, let editor = NSApp?.keyWindow?.firstResponder as? NSTextView,
           !(composerFocused && editor.string.isEmpty) {
            NSApp.sendAction(arrow.textCommand, to: editor, from: nil)
            return
        }
        switch arrow {
        case .up, .down: stepWorkspace(arrow.delta)
        case .left, .right: stepTab(arrow.delta)
        }
    }

    // MARK: - Composer focus

    /// Ask the visible composer to take keyboard focus (launch, app active, a switch, a sheet closing, after a send).
    /// Unforced (launch, app active) it is skipped while something else is being typed into: see `isEditingElsewhere`.
    /// `force` is for a transition you just made (a switch, a sheet or the palette closing): the field you were in is
    /// on its way out, so only an open overlay or sheet holds focus back.
    func requestComposerFocus(force: Bool = false) {
        composerFocusForced = force
        composerFocusToken &+= 1
    }

    /// True while an overlay or sheet is open, or (unless `ignoringFirstResponder`) a text field other than the
    /// composer has keyboard focus (⌘K's "Jump to…", a prompt card's answer field, the voice type-instead field…).
    func isEditingElsewhere(ignoringFirstResponder: Bool = false) -> Bool {
        if mismatchCovers || showPalette || showBooking || showCoverage || subagentsFor != nil { return true }
        guard let window = NSApp?.keyWindow else { return false }
        if window.sheetParent != nil { return true }
        if ignoringFirstResponder { return false }
        return window.firstResponder is NSTextView && !composerFocused
    }
}
