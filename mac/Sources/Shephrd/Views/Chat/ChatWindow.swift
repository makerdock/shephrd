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

    /// The messages to render, oldest first.
    func slice(_ messages: [ChatMessage]) -> [ChatMessage] {
        messages.count <= size ? messages : Array(messages.suffix(size))
    }

    func hiddenCount(of total: Int) -> Int { max(0, total - size) }

    mutating func loadEarlier() { size += Self.step }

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
