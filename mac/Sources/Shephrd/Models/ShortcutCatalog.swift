import SwiftUI

/// Every keyboard shortcut Shephrd defines, in one table that the Mac's menu bar (`ShephrdCommands`) and the iPhone/iPad
/// app both read (Foundation + SwiftUI only; compiled into the iOS app through `mobile/project.yml`). A key is defined
/// here once, so the two apps cannot drift: the Mac's menu has no `.keyboardShortcut` literal of its own (a test checks
/// the source), and an action that exists on one platform only is marked with it. Tests: `ShortcutCatalogTests`.
enum ShortcutAction: String, CaseIterable, Sendable {
    // Both apps.
    case jumpTo, previousWorkspace, nextWorkspace, previousTab, nextTab
    case previousWorkspaceTyping, nextWorkspaceTyping, previousTabTyping, nextTabTyping
    case send, needsYou, settings
    // The Mac only: the window, sidebar and side chat have no phone counterpart, and closing tabs, booking time and the
    // Playbook use routes that are not on the phone's LAN allowlist.
    case newWindow, closeTab, toggleSidebar, toggleSideChat, toggleDetails, showWorkspaces, showIdeas, previousSidebarTab, nextSidebarTab
    case bookTime, playbook, machines, devTools, terminal, showShortcuts, attachScreenshot
    // The phone only: the Workspaces list's search, the artifact browser and the media viewer.
    case search, back, forward, reload, find, previousItem, nextItem, dismiss, open
}

enum ShortcutPlatform: Sendable {
    case both, mac, phone

    func includes(_ other: ShortcutPlatform) -> Bool { self == .both || other == .both || self == other }
}

struct Shortcut: Sendable {
    let action: ShortcutAction
    let key: KeyEquivalent
    let modifiers: EventModifiers
    let title: String
    var platform: ShortcutPlatform = .both

    var keyboardShortcut: KeyboardShortcut { KeyboardShortcut(key, modifiers: modifiers) }

    /// "⌥⌘↑": the glyphs a hint shows (the Jump sheet's key list), in Apple's modifier order.
    var label: String {
        var s = ""
        if modifiers.contains(.control) { s += "⌃" }
        if modifiers.contains(.option) { s += "⌥" }
        if modifiers.contains(.shift) { s += "⇧" }
        if modifiers.contains(.command) { s += "⌘" }
        switch key {
        case .upArrow: s += "↑"
        case .downArrow: s += "↓"
        case .leftArrow: s += "←"
        case .rightArrow: s += "→"
        case .return: s += "↩"
        case .escape: s += "esc"
        default: s += String(key.character).uppercased()
        }
        return s
    }
}

enum ShortcutCatalog {
    static let all: [Shortcut] = [
        Shortcut(action: .jumpTo, key: "k", modifiers: .command, title: "Jump to…"),
        // ⌘-arrows navigate while the composer is empty; with text in it they stay the text field's (line and document
        // start/end) and the ⌥⌘ "typing" variants navigate instead.
        Shortcut(action: .previousWorkspace, key: .upArrow, modifiers: .command, title: "Previous Workspace"),
        Shortcut(action: .nextWorkspace, key: .downArrow, modifiers: .command, title: "Next Workspace"),
        Shortcut(action: .previousTab, key: .leftArrow, modifiers: .command, title: "Previous Tab"),
        Shortcut(action: .nextTab, key: .rightArrow, modifiers: .command, title: "Next Tab"),
        Shortcut(action: .previousWorkspaceTyping, key: .upArrow, modifiers: [.command, .option], title: "Previous Workspace"),
        Shortcut(action: .nextWorkspaceTyping, key: .downArrow, modifiers: [.command, .option], title: "Next Workspace"),
        Shortcut(action: .previousTabTyping, key: .leftArrow, modifiers: [.command, .option], title: "Previous Tab"),
        Shortcut(action: .nextTabTyping, key: .rightArrow, modifiers: [.command, .option], title: "Next Tab"),
        Shortcut(action: .send, key: .return, modifiers: .command, title: "Send"),
        // The Mac collapses its floating Needs-you bar; the phone opens the Needs-you inbox.
        Shortcut(action: .needsYou, key: "n", modifiers: [.option, .command], title: "Inbox"),
        // The Mac's ⌘, comes from its Settings scene; the phone binds it to ⋯ → Settings.
        Shortcut(action: .settings, key: ",", modifiers: .command, title: "Settings"),

        Shortcut(action: .newWindow, key: "n", modifiers: .command, title: "New Window", platform: .mac),
        Shortcut(action: .closeTab, key: "w", modifiers: .command, title: "Close Tab", platform: .mac),
        // ⌃⌘S is macOS's sidebar shortcut (⌘S stays Save's).
        Shortcut(action: .toggleSidebar, key: "s", modifiers: [.control, .command], title: "Toggle Sidebar", platform: .mac),
        Shortcut(action: .toggleSideChat, key: "\\", modifiers: .command, title: "Toggle Side Chat", platform: .mac),
        Shortcut(action: .toggleDetails, key: "\\", modifiers: [.shift, .command], title: "Toggle Details", platform: .mac),
        Shortcut(action: .showWorkspaces, key: "1", modifiers: [.control, .command], title: "Show Workspaces", platform: .mac),
        Shortcut(action: .showIdeas, key: "2", modifiers: [.control, .command], title: "Show Ideas", platform: .mac),
        Shortcut(action: .previousSidebarTab, key: .leftArrow, modifiers: [.control, .command], title: "Previous Sidebar Tab", platform: .mac),
        Shortcut(action: .nextSidebarTab, key: .rightArrow, modifiers: [.control, .command], title: "Next Sidebar Tab", platform: .mac),
        Shortcut(action: .bookTime, key: "b", modifiers: [.command, .shift], title: "Book Time with an Agent…", platform: .mac),
        Shortcut(action: .playbook, key: "p", modifiers: [.command, .shift], title: "Playbook…", platform: .mac),
        Shortcut(action: .machines, key: "m", modifiers: [.command, .shift], title: "Machines", platform: .mac),
        Shortcut(action: .terminal, key: "t", modifiers: [.option, .command], title: "New Terminal", platform: .mac),
        Shortcut(action: .devTools, key: "l", modifiers: [.option, .command], title: "Developer Tools", platform: .mac),
        // Help ▸ Keyboard Shortcuts (`ShortcutsHelpSheet`).
        Shortcut(action: .showShortcuts, key: "/", modifiers: .command, title: "Keyboard Shortcuts", platform: .mac),
        // Shephrd's own window as a pending attachment of the side chat's composer. Next to macOS's ⇧⌘3/4/5 screenshot
        // keys on purpose and free of them (⇧⌘2 is unused by the system).
        Shortcut(action: .attachScreenshot, key: "2", modifiers: [.shift, .command], title: "Attach Screenshot", platform: .mac),

        Shortcut(action: .search, key: "f", modifiers: .command, title: "Search Workspaces", platform: .phone),
        Shortcut(action: .back, key: "[", modifiers: .command, title: "Back", platform: .phone),
        Shortcut(action: .forward, key: "]", modifiers: .command, title: "Forward", platform: .phone),
        Shortcut(action: .reload, key: "r", modifiers: .command, title: "Reload", platform: .phone),
        Shortcut(action: .find, key: "f", modifiers: .command, title: "Find in Page", platform: .phone),
        Shortcut(action: .previousItem, key: .leftArrow, modifiers: [], title: "Previous Image", platform: .phone),
        Shortcut(action: .nextItem, key: .rightArrow, modifiers: [], title: "Next Image", platform: .phone),
        Shortcut(action: .dismiss, key: .escape, modifiers: [], title: "Close", platform: .phone),
        // The Jump sheet's highlighted row (its field is single-line, so Return types nothing there).
        Shortcut(action: .open, key: .return, modifiers: [], title: "Open", platform: .phone),
    ]

    /// Pairs that share keys on purpose because they live in different views (never on screen together): ⌘F searches
    /// the Workspaces list on the home, and finds in the page inside the artifact browser.
    static let sharedKeys: Set<Set<ShortcutAction>> = [[.search, .find]]

    private static let byAction = Dictionary(uniqueKeysWithValues: all.map { ($0.action, $0) })

    static func `for`(_ action: ShortcutAction) -> Shortcut { byAction[action]! }

    /// The shortcuts a platform shows (the phone's Jump sheet lists them, since an iPhone has no ⌘-hold overlay).
    static func on(_ platform: ShortcutPlatform) -> [Shortcut] { all.filter { $0.platform.includes(platform) } }

    /// Plain Return sends and ⇧Return / ⌥Return type a newline, on a hardware keyboard anywhere (the Mac's
    /// `Composer.returnAction` and the phone's composer share this rule).
    static func returnSends(_ modifiers: EventModifiers) -> Bool {
        !(modifiers.contains(.shift) || modifiers.contains(.option))
    }

    /// The page `delta` steps from `current` in `pages`, or nil at either end (an item at the end of its list is
    /// disabled, so the key falls through). A `current` that isn't in the list counts as the first page.
    static func adjacent<T: Equatable>(_ pages: [T], from current: T?, by delta: Int) -> T? {
        guard !pages.isEmpty else { return nil }
        let i = current.flatMap { pages.firstIndex(of: $0) } ?? 0
        return pages.indices.contains(i + delta) ? pages[i + delta] : nil
    }
}

extension View {
    /// Binds `action`'s shortcut from the catalog; `enabled: false` unbinds it (the key falls through, to a text field).
    func shortcut(_ action: ShortcutAction, enabled: Bool = true) -> some View {
        keyboardShortcut(enabled ? ShortcutCatalog.for(action).keyboardShortcut : nil)
    }
}
