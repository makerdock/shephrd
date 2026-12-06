import Foundation

// The files a sent message names. The composers (Mac and iPhone) upload each attachment and put its server path on its own
// line after the words (`withAttachments` on the server), so the stored message keeps the path for the agent. Nothing
// else is stored, so the chats find them again here: a path of the shape the server writes,
// `<dataDir>/uploads/<workspace>/<16 hex>.<ext>` (`/root/.shephrd/uploads/…`, `~/.shephrd/uploads/…`, or a custom data
// dir), leaves the bubble's words and draws as a 52 pt thumbnail or a file chip. Foundation only: the iPhone app compiles
// this file as-is (mobile/project.yml). Tested in Tests/ShephrdTests/SentAttachmentsTests.swift.

struct SentAttachment: Hashable, Identifiable, Sendable {
    /// As written in the message: absolute, or `~/`.
    var path: String

    var id: String { path }
    var ext: String { (path as NSString).pathExtension.lowercased() }
    var isImage: Bool { SentAttachments.imageExtensions.contains(ext) }
    /// The image as chat media, so it loads and opens in the viewer like any other (`/api/media`, token-gated).
    var media: ChatMedia { ChatMedia(src: path, alt: "", kind: .image) }

    /// What a file chip says: the stored name is a random id, so the type is the useful part.
    var title: String {
        switch ext {
        case "pdf": return "PDF document"
        case "txt": return "Text file"
        default: return isImage ? "Image" : "File"
        }
    }

    var symbol: String { ext == "pdf" ? "doc.richtext" : isImage ? "photo" : "doc.text" }
}

enum SentAttachments {
    static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "heic", "gif"]

    /// A server upload path anywhere in the text. Not the tail of a longer path or a URL; no spaces (the server names the
    /// file itself), so a path in prose ends where the word does.
    private static let pattern = try! NSRegularExpression(
        pattern: #"(?<![\w/.~:-])(?:~/|/)(?:[^\s"'<>`()\[\]]*?/)?uploads/[^/\s"'<>`]+/[0-9a-f]{16}\.(?:png|jpe?g|webp|heic|gif|pdf|txt)(?![\w/]|\.\w)"#)

    /// The words without the upload paths (blank lines they leave collapsed), and the attachments in order, each once.
    static func split(_ text: String) -> (text: String, items: [SentAttachment]) {
        guard text.contains("uploads/") else { return (text, []) }
        let ns = text as NSString
        let found = pattern.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !found.isEmpty else { return (text, []) }
        var items: [SentAttachment] = []
        let rest = NSMutableString(string: text)
        for m in found.reversed() { rest.replaceCharacters(in: m.range, with: "") }
        for m in found {
            let a = SentAttachment(path: ns.substring(with: m.range))
            if !items.contains(a) { items.append(a) }
        }
        let tidy = (rest as String)
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.replacingOccurrences(of: #"[ \t]+$"#, with: "", options: .regularExpression) }
            .joined(separator: "\n")
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (tidy, items)
    }
}
