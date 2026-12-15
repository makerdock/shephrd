import AppKit
import SwiftUI

/// Keyboard control of a Needs-you field (`.needsYouKeyboard`): ←/→ and ↑/↓ (or ⌥ with them) page its cards in the key
/// window, the current card then shows a focus ring, and Return runs that card's primary choice (`CardPrimary`). Esc or
/// a click drops the ring. The composer holds focus nearly always, so an EMPTY composer does not block the arrows (it
/// has nothing for them to move, as with the Navigate menu's ⌘-arrows); a composer with text, any other text field and
/// the terminal takeover keep every arrow, so ⌥← / ⌥→ stay word jumps there.
enum NeedsKeyboard {
    enum Action: Equatable { case previous, next, primary, disengage }

    /// What has keyboard focus, as far as these keys care.
    enum Focus: Equatable {
        /// Nothing takes typed text and nothing is a list or control (the window's content).
        case idle
        /// The main composer, with nothing typed.
        case emptyComposer
        /// A list or control (sidebar table, button, pop-up) that uses plain arrows itself.
        case control
        /// Takes typed text: a text field, the composer with text, the terminal takeover.
        case text
    }

    static let leftArrow: UInt16 = 123
    static let rightArrow: UInt16 = 124
    static let downArrow: UInt16 = 125
    static let upArrow: UInt16 = 126
    static let returnKey: UInt16 = 36
    static let enterKey: UInt16 = 76
    static let escape: UInt16 = 53

    /// What a key press does, or nil to leave it alone. `engaged`: the ring is showing (Return and Esc act only then).
    /// Plain arrows page from `.idle` and `.emptyComposer`; ⌥-arrows also from `.control`; Return and Esc never while
    /// the composer has focus (Return sends, Esc is the composer's).
    static func action(keyCode: UInt16, modifiers: NSEvent.ModifierFlags, focus: Focus, engaged: Bool, isKeyWindow: Bool) -> Action? {
        guard isKeyWindow, focus != .text else { return nil }
        // Arrow keys carry .function / .numericPad; only the keys the user holds count.
        let held = modifiers.intersection(.deviceIndependentFlagsMask).subtracting([.function, .numericPad, .capsLock])
        let arrowOK = held == .option || (held.isEmpty && (focus == .idle || focus == .emptyComposer))
        switch keyCode {
        case leftArrow where arrowOK, upArrow where arrowOK: return .previous
        case rightArrow where arrowOK, downArrow where arrowOK: return .next
        case returnKey where held.isEmpty && engaged && focus != .emptyComposer,
             enterKey where held.isEmpty && engaged && focus != .emptyComposer: return .primary
        case escape where held.isEmpty && engaged && focus != .emptyComposer: return .disengage
        default: return nil
        }
    }

    /// The index `delta` cards on from `current`, wrapping at both ends; `current` past the end (a card just went) is
    /// clamped to the last first. Nil when there are no cards.
    static func step(from current: Int, by delta: Int, count: Int) -> Int? {
        guard count > 0 else { return nil }
        let start = min(max(current, 0), count - 1)
        return ((start + delta) % count + count) % count
    }

    /// The card id to show after the list went from `before` to `after` (ids in order). The one on screen stays put
    /// whatever arrives or leaves around it; with none pinned yet the one that was first stays first. Only when it is
    /// itself gone does the next card take over, else the previous one. Nil when no cards are left.
    static func settle(current: String?, before: [String], after: [String]) -> String? {
        guard let first = after.first else { return nil }
        guard let current else { return before.first.flatMap { after.contains($0) ? $0 : nil } ?? first }
        if after.contains(current) { return current }
        guard let at = before.firstIndex(of: current) else { return first }
        let kept = Set(after)
        return before[(at + 1)...].first(where: kept.contains) ?? before[..<at].last(where: kept.contains) ?? first
    }

    /// The window's focus for `action`: the first responder as an AppKit text view (every SwiftUI text field's field
    /// editor, the composer) or the terminal takeover's key view is `.text`, unless it is the main composer and empty.
    /// `composerFocused` mirrors `AppStore.composerFocused`.
    @MainActor static func focus(_ window: NSWindow?, composerFocused: Bool) -> Focus {
        guard let r = window?.firstResponder else { return .idle }
        if let editor = r as? NSTextView { return composerFocused && editor.string.isEmpty ? .emptyComposer : .text }
        if r is TerminalKeyCatcher.KeyView { return .text }
        return r is NSControl || r is NSTableView || r is NSOutlineView ? .control : .idle
    }
}

/// The one choice Return makes on a card: the recommended option, the primary outcome decision, or Open. Nil when the
/// card has no single safe answer (no recommendation, a permission prompt, a note needed first, Merge: always two taps).
enum CardPrimary: Equatable {
    case option(Int)
    case decision(OutcomeDecisionKind)
    case promptOption(Int)
    case open

    static func of(_ item: AttentionItem, canOpen: Bool) -> CardPrimary? {
        if let prompt = item.prompt {
            // A question with one single-pick part and a "(Recommended)" option; permissions are never answered blind.
            guard prompt.kind == .question, prompt.questions.count == 1, !prompt.questions[0].multiSelect,
                  let opt = prompt.questions[0].options.first(where: { isRecommended($0.label) }) else { return nil }
            return .promptOption(opt.n)
        }
        if item.secret != nil || item.screenPrompt != nil || item.isIdeaCard { return nil }
        if item.delivery != nil {
            guard let first = item.decisions.first, first != .requestChanges, first != .retry else { return nil }
            return .decision(first)
        }
        if !item.options.isEmpty, item.kind == .approval || item.kind == .blocked {
            let byChoice = item.chat?.choices.firstIndex(where: \.isRecommended)
            let i = byChoice ?? item.options.firstIndex(where: { isRecommended($0.label) })
            return i.flatMap { item.options.indices.contains($0) ? .option($0) : nil }
        }
        if canOpen, !item.prSettled, item.kind == .done || (item.kind == .pr && item.actions.contains("open")) { return .open }
        return nil
    }

    private static func isRecommended(_ label: String) -> Bool { label.localizedCaseInsensitiveContains("(recommended)") }
}

extension AppStore {
    /// A full-window view lies over the Needs-you field: the image viewer (← → step through its images), an artifact
    /// (arrows scroll it), ⌘K or the version-mismatch screen. Whatever has key focus in it, also while it still loads.
    var coversNeedsYou: Bool { mediaViewer != nil || viewingArtifact != nil || showPalette || mismatchCovers }

    /// Runs a card's `CardPrimary` the way its button does. False when the card has none.
    @discardableResult
    func runPrimary(_ item: AttentionItem) -> Bool {
        guard let primary = CardPrimary.of(item, canOpen: canOpenSession(item)) else { return false }
        switch primary {
        case .option(let i): answer(item, optionIndex: i)
        case .decision(let d): Task { _ = await decide(item, d) }
        case .promptOption(let n): if let p = item.prompt { answerPendingPrompt(p, .init(answers: [.init(choices: [n])])) }
        case .open: openAttention(item)
        }
        return true
    }
}

private struct NeedsKeyFocusKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// The Needs-you field is under keyboard control: its current card draws the focus ring.
    var needsKeyFocus: Bool {
        get { self[NeedsKeyFocusKey.self] }
        set { self[NeedsKeyFocusKey.self] = newValue }
    }
}

extension View {
    /// Keyboard control of a Needs-you field for `workspaceId` (see `NeedsKeyboard`). `revealed` false (its section is
    /// folded): the first arrow calls `reveal` and only shows the ring.
    func needsYouKeyboard(workspaceId: String, revealed: Bool = true, reveal: @escaping () -> Void = {}) -> some View {
        modifier(NeedsYouKeyboardModifier(workspaceId: workspaceId, revealed: revealed, reveal: reveal))
    }
}

private struct NeedsYouKeyboardModifier: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var workspaceId: String
    var revealed: Bool
    var reveal: () -> Void
    @State private var engaged = false

    func body(content: Content) -> some View {
        content
            .environment(\.needsKeyFocus, engaged && revealed)
            .background { if !snapshot { NeedsKeyCatcher(engaged: engaged, composerFocused: { store.composerFocused }, onAction: handle, onClick: { engaged = false }) } }
            .onChange(of: revealed) { _, now in if !now { engaged = false } }
    }

    private func handle(_ action: NeedsKeyboard.Action) -> Bool {
        // Something covers the cards: the arrows (and Return, Esc) are that view's, not a hidden card's.
        if store.coversNeedsYou { return false }
        let items = store.attentionItems(workspaceId)
        switch action {
        case .previous, .next:
            guard revealed else { reveal(); engaged = true; return true }
            engaged = true
            withAnimation(Motion.standard) { store.pageAttention(workspaceId, by: action == .next ? 1 : -1) }
            return true
        case .primary:
            guard !items.isEmpty else { return false }
            return store.runPrimary(items[min(store.currentAttentionIndex(workspaceId), items.count - 1)])
        case .disengage:
            engaged = false
            return true
        }
    }
}

/// A zero-size view that watches its window's key presses while it is in one.
private struct NeedsKeyCatcher: NSViewRepresentable {
    var engaged: Bool
    var composerFocused: () -> Bool
    var onAction: (NeedsKeyboard.Action) -> Bool
    var onClick: () -> Void

    func makeNSView(context: Context) -> CatchView { CatchView() }

    func updateNSView(_ view: CatchView, context: Context) {
        view.engaged = engaged
        view.composerFocused = composerFocused
        view.onAction = onAction
        view.onClick = onClick
    }

    static func dismantleNSView(_ view: CatchView, coordinator: ()) { view.stopWatching() }

    final class CatchView: NSView {
        var engaged = false
        var composerFocused: () -> Bool = { false }
        var onAction: ((NeedsKeyboard.Action) -> Bool)?
        var onClick: (() -> Void)?
        private var monitor: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return stopWatching() }
            guard monitor == nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown]) { [weak self] event in
                self?.handle(event) ?? event
            }
        }

        func stopWatching() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
        }

        deinit { if let monitor { NSEvent.removeMonitor(monitor) } }

        private func handle(_ event: NSEvent) -> NSEvent? {
            guard let window, event.window === window else { return event }
            if event.type == .leftMouseDown {
                if engaged { onClick?() }
                return event
            }
            guard let action = NeedsKeyboard.action(keyCode: event.keyCode, modifiers: event.modifierFlags,
                                                    focus: NeedsKeyboard.focus(window, composerFocused: composerFocused()), engaged: engaged,
                                                    isKeyWindow: window.isKeyWindow),
                  onAction?(action) == true else { return event }
            return nil
        }
    }
}
