import Foundation

/// How much of a loaded thread the chat renders. A long thread (every page loaded so far; the stress harness has 3,000
/// messages) used to be one `ChatItem` per row in the stack: even lazily, each append diffed and re-estimated all of
/// them. The window is the newest `size` messages; scrolling to its top grows it by a page (`step`), and a jump to an
/// older message (`ChatFocus`, a quoted reply) widens it to include the target. Nothing is dropped from the store.
struct ChatWindow: Equatable {
    static let initialSize = 120
    static let step = 60
    /// Messages kept above a jump target, so it doesn't land on the window's first row.
    static let margin = 12
    /// The newest rows built eagerly, not by the lazy stack, so the end of the chat is never a guess (`ChatTranscriptRows`).
    static let tailRows = 16

    var size = ChatWindow.initialSize
    /// While you read further up, the first message rendered: the window then starts no later than it, so a new message at the
    /// end does not take a row away above what you are reading (`hold`).
    private(set) var firstId: String?

    /// Where in `messages` the rendered part starts: everything before it is loaded and not drawn.
    func start(in messages: [ChatMessage]) -> Int {
        let newest = hiddenCount(of: messages.count)
        // From the end: the held message is about `size` from it, in a thread of thousands.
        guard let firstId, let i = messages.lastIndex(where: { $0.id == firstId }) else { return newest }
        return min(i, newest)
    }

    /// The messages to render, oldest first.
    func slice(_ messages: [ChatMessage]) -> [ChatMessage] {
        let start = self.start(in: messages)
        return start == 0 ? messages : Array(messages[start...])
    }

    func hiddenCount(of total: Int) -> Int { max(0, total - size) }

    mutating func loadEarlier(in messages: [ChatMessage]) {
        let start = self.start(in: messages)
        size += Self.step
        if firstId != nil, !messages.isEmpty { firstId = messages[max(0, start - Self.step)].id }
    }

    /// You scrolled up (or the first rendered row changed while you were there): keep what is rendered now.
    mutating func hold(in messages: [ChatMessage]) {
        firstId = messages.isEmpty ? nil : messages[start(in: messages)].id
    }

    /// Following the end again by hand: the newest `size` messages, as before.
    mutating func release() { firstId = nil }

    /// Going to the newest message from further up (a send, the ↓ button): only the rows the end is made of (`tailRows`),
    /// the rest a page away, so the jump crosses no lazy estimate. Not for following again by hand (`release`).
    mutating func collapse() { firstId = nil; size = Self.tailRows }

    /// Widens the window so `messages[index]` and a margin above it are rendered.
    mutating func reveal(index: Int, of total: Int) {
        size = max(size, total - index + Self.margin)
    }

    /// The index in `messages` a focus points at: its message, else the first message at or after its time.
    static func index(of focus: ChatFocus, in messages: [ChatMessage]) -> Int? {
        if let id = focus.messageId, let i = messages.firstIndex(where: { $0.id == id }) { return i }
        return messages.firstIndex { $0.ts >= focus.at - 1000 }
    }
}

/// Where the thread's rows split into the lazy stack and the eager tail under it (`ChatTranscriptRows`). A row that
/// crosses is built again (its text selection goes, its height is an estimate until it is drawn), so the split stays at
/// one row and moves in steps; at the newest `ChatWindow.tailRows` alone, every new row pushed one across, under the
/// reader's eyes.
struct ChatTail: Equatable {
    /// The most eager rows while following, and while you read further up (where the tail can be what you are reading).
    static let most = 32
    static let mostWhileReading = 64

    /// The first eager row.
    private(set) var firstId: String?

    /// The index of the first eager row: never fewer than the newest `tailRows`.
    func split(_ items: [ChatItem], following: Bool) -> Int {
        let newest = max(0, items.count - ChatWindow.tailRows)
        guard let firstId, let i = items.lastIndex(where: { $0.id == firstId }) else { return newest }
        let split = min(i, newest)
        return items.count - split <= (following ? Self.most : Self.mostWhileReading) ? split : newest
    }

    /// Keeps the split where it is now.
    mutating func settle(_ items: [ChatItem], following: Bool) {
        firstId = items.isEmpty ? nil : items[split(items, following: following)].id
    }
}
