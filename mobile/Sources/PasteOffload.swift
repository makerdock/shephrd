import Foundation

/// The phone's half of the Mac's `PasteOffload.swift` (#216): a large paste becomes an uploaded `text/plain` file
/// (`POST /api/workspaces/:id/uploads`, on the LAN allowlist), and only its path goes into the message, like an image.
/// The Mac catches ⌘V before the field sees it; iOS has no paste key, so the phone recognises a large pasted chunk in
/// the composer's `onChange` (one contiguous insertion) and takes it back out to upload (`ChatView.offloadPasted`).
enum PhonePasteOffload {
    /// At least this many characters, or this many lines, before a paste is offloaded to a file.
    /// Same thresholds and rule as the Mac's `PasteOffload`.
    static let minChars = 1500
    static let minLines = 30

    /// Whether this pasted text should become a file reference instead of going into the box. Never walks more than
    /// `minChars` characters, so a huge paste is as cheap to judge as a small one.
    static func shouldOffload(_ text: String) -> Bool {
        if text.index(text.startIndex, offsetBy: minChars, limitedBy: text.endIndex) != nil { return true }
        // `isNewline` also counts "\r\n" (one Character). A trailing newline ends the last line; it doesn't start another.
        let breaks = text.reduce(0) { $0 + ($1.isNewline ? 1 : 0) }
        let lines = text.last?.isNewline == true ? breaks : breaks + 1
        return lines >= minLines
    }

    /// The string a paste added: what `new` is `old` plus, when the change is one contiguous insertion (typing or
    /// deleting a few characters isn't, and dictation's chunked insertions stay below `minChars`). nil otherwise.
    static func inserted(old: String, new: String) -> String? {
        let o = Array(old), n = Array(new)
        guard n.count > o.count else { return nil }
        var prefix = 0
        while prefix < o.count, o[prefix] == n[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < o.count - prefix, o[o.count - 1 - suffix] == n[n.count - 1 - suffix] { suffix += 1 }
        // Every character of `old` is accounted for by the shared ends: a pure insertion, not an edit.
        guard prefix + suffix == o.count else { return nil }
        return String(n[prefix ..< n.count - suffix])
    }

    /// `text` with `path` on its own line at the end, and the next line started so what is typed next doesn't join the
    /// path. Everything already in the box is kept as it is (`PasteOffload.adding`).
    static func adding(path: String, to text: String) -> String {
        let separator = text.isEmpty || text.last?.isNewline == true ? "" : "\n"
        return text + separator + path + "\n"
    }
}

/// One offloaded paste in a composer (`ChatView`): uploading while `failure` is nil. The pasted text is kept until the
/// upload lands, so a failure can retry it or put the words back.
struct PasteUpload: Equatable {
    let id = UUID()
    let text: String
    var failure: String?

    var uploading: Bool { failure == nil }
}
