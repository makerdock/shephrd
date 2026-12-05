import SwiftUI

/// Every keyboard shortcut Shephrd defines, in one table that the Mac's menu bar and the iPhone/iPad app both read
/// (Foundation + SwiftUI only; compiled into the iOS app through `mobile/project.yml`). Keys that exist on one platform
/// only are marked, so a binding is never defined twice with different keys. Tests: `ShortcutCatalogTests`.
enum ShortcutAction: String, CaseIterable, Sendable {
    case jumpTo, previousWorkspace, nextWorkspace, previousTab, nextTab
    case previousWorkspaceTyping, nextWorkspaceTyping, previousTabTyping, nextTabTyping
    case send, needsYou, settings, search
    case back, forward, reload, find
}

struct Shortcut: Sendable {
    let action: ShortcutAction
    let key: KeyEquivalent
    let modifiers: EventModifiers
    let title: String

    var keyboardShortcut: KeyboardShortcut { KeyboardShortcut(key, modifiers: modifiers) }

    /// "⌥⌘↑": the glyphs a hint or the Jump sheet shows.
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
        default: s += String(key.character).uppercased()
        }
        return s
    }
}

enum ShortcutCatalog {
    static let all: [Shortcut] = [
        Shortcut(action: .jumpTo, key: "k", modifiers: .command, title: "Jump to Workspace or Project…"),
        Shortcut(action: .previousWorkspace, key: .upArrow, modifiers: .command, title: "Previous Workspace"),
        Shortcut(action: .nextWorkspace, key: .downArrow, modifiers: .command, title: "Next Workspace"),
        Shortcut(action: .previousTab, key: .leftArrow, modifiers: .command, title: "Previous Tab"),
        Shortcut(action: .nextTab, key: .rightArrow, modifiers: .command, title: "Next Tab"),
        Shortcut(action: .previousWorkspaceTyping, key: .upArrow, modifiers: [.command, .option], title: "Previous Workspace"),
        Shortcut(action: .nextWorkspaceTyping, key: .downArrow, modifiers: [.command, .option], title: "Next Workspace"),
        Shortcut(action: .previousTabTyping, key: .leftArrow, modifiers: [.command, .option], title: "Previous Tab"),
        Shortcut(action: .nextTabTyping, key: .rightArrow, modifiers: [.command, .option], title: "Next Tab"),
        Shortcut(action: .send, key: .return, modifiers: .command, title: "Send"),
        Shortcut(action: .needsYou, key: "n", modifiers: [.option, .command], title: "Needs You"),
        Shortcut(action: .settings, key: ",", modifiers: .command, title: "Settings"),
        Shortcut(action: .search, key: "f", modifiers: .command, title: "Search"),
        Shortcut(action: .back, key: "[", modifiers: .command, title: "Back"),
        Shortcut(action: .forward, key: "]", modifiers: .command, title: "Forward"),
        Shortcut(action: .reload, key: "r", modifiers: .command, title: "Reload"),
        Shortcut(action: .find, key: "f", modifiers: .command, title: "Find in Page"),
    ]

    static func `for`(_ action: ShortcutAction) -> Shortcut {
        all.first { $0.action == action }!
    }

    /// Plain Return sends and ⇧Return / ⌥Return type a newline, on a hardware keyboard anywhere (the Mac's
    /// `Composer.returnAction` and the phone's composer share this rule).
    static func returnSends(_ modifiers: EventModifiers) -> Bool {
        !(modifiers.contains(.shift) || modifiers.contains(.option))
    }
}

extension View {
    /// Binds `action`'s shortcut from the catalog.
    func shortcut(_ action: ShortcutAction) -> some View {
        keyboardShortcut(ShortcutCatalog.for(action).keyboardShortcut)
    }
}
