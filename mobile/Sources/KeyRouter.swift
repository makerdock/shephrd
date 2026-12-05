import SwiftUI
import UIKit

/// Hardware-keyboard shortcuts on the phone and iPad, all through `UIKeyCommand`s on each window's root view controller
/// (the end of every responder chain, sheets included), from the shared `ShortcutCatalog`.
///
/// Not SwiftUI's `.keyboardShortcut`: iOS gives its own handling first claim on the keys the Mac uses most. A paging
/// scroll view takes ⌘-arrows, a sheet and a text field take esc and Return, so those shortcuts never fired (measured
/// with `KeyboardShortcutsUITests`). These commands set `wantsPriorityOverSystemBehavior`, so they come first; that's
/// why the home unbinds the plain ⌘-arrows while the composer has text (they stay the text field's) and binds the ⌥⌘
/// ones in their place.
///
/// Screens register a **scope** (`keyScope`) while they are on screen, newest on top. A key goes to the newest scope that
/// binds it. A **modal** scope (a sheet or full-screen viewer, `escapeDismisses`) hides every scope under it, so ⌘↓
/// behind the Jump sheet doesn't page the home. On an iPad the commands' titles fill the ⌘-hold overlay.
@MainActor
final class KeyRouter {
    static let shared = KeyRouter()

    private struct Scope {
        let id: UUID
        var modal: Bool
        var bindings: [KeyBinding]
    }

    private var scopes: [Scope] = []
    /// The combos installed now and the controllers they are on, so an update that changes neither doesn't touch UIKit.
    private var installed: [String] = []
    private var installedOn: [ObjectIdentifier] = []
    private var handlers: [String: () -> Void] = [:]

    func set(_ id: UUID, modal: Bool, bindings: [KeyBinding]) {
        if let i = scopes.firstIndex(where: { $0.id == id }) {
            scopes[i].modal = modal
            scopes[i].bindings = bindings
        } else {
            scopes.append(Scope(id: id, modal: modal, bindings: bindings))
        }
        sync()
    }

    func remove(_ id: UUID) {
        scopes.removeAll { $0.id == id }
        sync()
    }

    /// The bindings that answer now: from the newest scope down to (and including) the first modal one; of two that
    /// bind the same keys, the newer wins.
    private func active() -> [KeyBinding] {
        var taken = Set<String>()
        var out: [KeyBinding] = []
        for scope in scopes.reversed() {
            for b in scope.bindings where b.enabled && !taken.contains(b.combo) {
                taken.insert(b.combo)
                out.append(b)
            }
            if scope.modal { break }
        }
        return out
    }

    private func sync() {
        let bindings = active()
        handlers = Dictionary(bindings.map { ($0.combo, $0.run) }, uniquingKeysWith: { first, _ in first })
        let signature = bindings.map(\.combo).sorted()
        let controllers = Self.controllers()
        let ids = controllers.map(ObjectIdentifier.init)
        guard signature != installed || ids != installedOn else { return }
        installed = signature
        installedOn = ids
        let commands = bindings.map(\.command)
        for vc in controllers {
            for c in vc.keyCommands ?? [] where c.action == #selector(UIViewController.shephrdKeyCommand(_:)) {
                vc.removeKeyCommand(c)
            }
            commands.forEach(vc.addKeyCommand)
        }
    }

    func fire(_ command: UIKeyCommand) {
        handlers[KeyBinding.combo(command.input ?? "", command.modifierFlags)]?()
    }

    /// Each window's root view controller and everything presented over it. A sheet's controller isn't always chained
    /// to the root (esc in a sheet never reached commands on the root alone), so each gets the commands.
    private static func controllers() -> [UIViewController] {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .compactMap(\.rootViewController)
            .flatMap { root in sequence(first: root, next: \.presentedViewController) }
    }
}

extension UIViewController {
    /// Every `KeyRouter` command's action; whichever view controller in the chain gets it hands it to the router.
    @objc func shephrdKeyCommand(_ sender: UIKeyCommand) {
        KeyRouter.shared.fire(sender)
    }
}

/// One catalog shortcut bound to what it does here. `enabled: false` leaves the keys to whatever is under it (a text field).
struct KeyBinding {
    let action: ShortcutAction
    var enabled = true
    let run: () -> Void

    init(_ action: ShortcutAction, enabled: Bool = true, _ run: @escaping () -> Void) {
        self.action = action
        self.enabled = enabled
        self.run = run
    }

    private var shortcut: Shortcut { ShortcutCatalog.for(action) }

    var input: String {
        switch shortcut.key {
        case .upArrow: UIKeyCommand.inputUpArrow
        case .downArrow: UIKeyCommand.inputDownArrow
        case .leftArrow: UIKeyCommand.inputLeftArrow
        case .rightArrow: UIKeyCommand.inputRightArrow
        case .escape: UIKeyCommand.inputEscape
        case .return: "\r"
        default: String(shortcut.key.character)
        }
    }

    var flags: UIKeyModifierFlags {
        var f: UIKeyModifierFlags = []
        if shortcut.modifiers.contains(.command) { f.insert(.command) }
        if shortcut.modifiers.contains(.option) { f.insert(.alternate) }
        if shortcut.modifiers.contains(.shift) { f.insert(.shift) }
        if shortcut.modifiers.contains(.control) { f.insert(.control) }
        return f
    }

    var combo: String { Self.combo(input, flags) }

    static func combo(_ input: String, _ flags: UIKeyModifierFlags) -> String {
        // Only the four modifiers: a key command can arrive with others set (caps lock, the numeric pad's arrows).
        let mods = flags.intersection([.command, .alternate, .shift, .control])
        return "\(input.lowercased())|\(mods.rawValue)"
    }

    var command: UIKeyCommand {
        let c = UIKeyCommand(title: shortcut.title, action: #selector(UIViewController.shephrdKeyCommand(_:)),
                             input: input, modifierFlags: flags)
        c.discoverabilityTitle = shortcut.title
        c.wantsPriorityOverSystemBehavior = true
        return c
    }
}

extension View {
    /// Binds `bindings` while this view is on screen (`KeyRouter`). `modal`: nothing under it answers.
    func keyScope(modal: Bool = false, _ bindings: [KeyBinding]) -> some View {
        modifier(KeyScope(modal: modal, bindings: bindings))
    }

    /// The root of a sheet or full-screen cover: esc closes it (`dismiss` of its presentation), `extra` adds its own
    /// keys, and the screens under it stop answering.
    func escapeDismisses(_ extra: [KeyBinding] = []) -> some View { modifier(EscapeDismiss(extra: extra)) }
}

private struct KeyScope: ViewModifier {
    let modal: Bool
    let bindings: [KeyBinding]
    @State private var id = UUID()
    @State private var onScreen = false

    func body(content: Content) -> some View {
        // Each render hands the router the current closures (they capture this render's state).
        if onScreen { KeyRouter.shared.set(id, modal: modal, bindings: bindings) }
        return content
            .onAppear {
                onScreen = true
                KeyRouter.shared.set(id, modal: modal, bindings: bindings)
            }
            .onDisappear {
                onScreen = false
                KeyRouter.shared.remove(id)
            }
    }
}

private struct EscapeDismiss: ViewModifier {
    @Environment(\.dismiss) private var dismiss
    let extra: [KeyBinding]

    func body(content: Content) -> some View {
        content.keyScope(modal: true, [KeyBinding(.dismiss) { dismiss() }] + extra)
    }
}
