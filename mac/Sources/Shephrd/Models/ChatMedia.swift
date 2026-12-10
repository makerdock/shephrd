import Foundation

// Images and videos named in chat message text, found so the Mac and iPhone chats can draw them inline instead of as
// alt text or a blue path. Foundation only (plus `AttentionMedia` from Wire.swift): the iPhone app compiles this file
// as-is (mobile/project.yml), so both clients split a message the same way. Tested in Tests/ShephrdTests/ChatMediaTests.swift.
//
// Found: markdown images `![alt](src)`, bare absolute or `~/` paths, and http(s) URLs, ending in an image or video
// extension. Never inside fenced code or inline code, never a plain markdown link `[x](y.png)` (that stays a link).

/// Where an image came from, for the full-screen viewer's first line: the Session (nil for the Workspace agent's chat) in
/// its Workspace, and when the Session started (`Orchestrator.startedAt`) or, with no Session or no start known, when the
/// image was sent. Foundation only: the iPhone compiles this too.
struct MediaOrigin: Hashable, Sendable {
    /// The Session's name; nil in the Workspace agent's chat.
    var session: String?
    var workspace: String?
    /// Milliseconds since 1970.
    var startedAt: Double?
    var sentAt: Double?

    /// "Fix the login bug · shephrd": the Session and its Workspace (the Workspace alone for the Workspace agent).
    var title: String {
        let parts = [session, workspace].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        var out: [String] = []
        for p in parts where !out.contains(p) { out.append(p) }
        return out.joined(separator: " · ")
    }

    /// The time the line is about: the Session's start, else the image's sending.
    var when: (label: String, date: Date)? {
        if let startedAt { return ("Started", Date(timeIntervalSince1970: startedAt / 1000)) }
        if let sentAt { return ("Sent", Date(timeIntervalSince1970: sentAt / 1000)) }
        return nil
    }

    /// "Started 2 hr. ago" (or "Started just now").
    func whenText(now: Date = Date()) -> String? {
        guard let w = when else { return nil }
        if now.timeIntervalSince(w.date) < 60 { return "\(w.label) just now" }
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .abbreviated
        return "\(w.label) \(f.localizedString(for: w.date, relativeTo: now))"
    }

    /// The exact time, for a tooltip: "Dec 9, 21:05" (with the year when it isn't this one).
    func whenHelp(now: Date = Date()) -> String? {
        guard let w = when else { return nil }
        let sameYear = Calendar.current.isDate(w.date, equalTo: now, toGranularity: .year)
        let style = Date.FormatStyle(date: .abbreviated, time: .shortened)
        return sameYear ? w.date.formatted(Date.FormatStyle().month(.abbreviated).day().hour().minute()) : w.date.formatted(style)
    }

    var isEmpty: Bool { title.isEmpty && when == nil }
}

/// Where media sits, as ids only (cheap to carry in the environment, and nothing redraws when a name changes): the viewer
/// turns it into a `MediaOrigin` when an image is opened. `sentAt` is the message's time, in milliseconds.
struct MediaSource: Hashable, Sendable {
    var orchestratorId: String?
    var workspaceId: String?
    var sentAt: Double?
}

enum ChatMediaKind: String, Hashable, Sendable { case image, video }

struct ChatMedia: Hashable, Identifiable, Sendable {
    /// As written: an absolute or `~/` path, an http(s) URL, or the server's own `/api/media?path=` URL.
    var src: String
    /// The markdown alt text, or "" for a bare path or URL.
    var alt: String
    var kind: ChatMediaKind
    /// The image's size in pixels when the source says (a Needs-you card's `AttentionMedia.width`/`height`), so its tile
    /// has the right shape before the bytes arrive. Nil: read from the file's header, or unknown.
    var pixelWidth: Double? = nil
    var pixelHeight: Double? = nil
    /// The server's reason it couldn't keep this file ("Image not kept: …"), shown in the placeholder instead of the
    /// generic "Image no longer available" line (`AttentionMedia.unavailable`).
    var unavailable: String? = nil

    var id: String { src }

    var isRemote: Bool { src.lowercased().hasPrefix("http://") || src.lowercased().hasPrefix("https://") }

    /// A file the server serves from its own routes other than `/api/media` (an artifact's image,
    /// `/api/artifacts/<id>/<file>`; an idea's logo, `/api/ideas/<id>/files/<file>`): always fetched from the server,
    /// never read from the disk.
    var isServed: Bool { src.hasPrefix("/api/") && !src.hasPrefix("/api/media?") }

    /// A Needs-you card's media item (`AttentionItem.media`) as a chat image, so cards and chat draw it with the same
    /// thumbnail, placeholder and viewer. Its caption is the alt text; a stored copy's `from` names the original.
    init(attention m: AttentionMedia) {
        src = m.url
        alt = m.caption ?? ""
        kind = m.isVideo ? .video : .image
        pixelWidth = m.width
        pixelHeight = m.height
        unavailable = m.unavailable
    }

    init(src: String, alt: String, kind: ChatMediaKind) {
        self.src = src
        self.alt = alt
        self.kind = kind
    }

    /// A card's media as chat media, in order, each source once (the views key on it).
    static func card(_ media: [AttentionMedia]) -> [ChatMedia] {
        var seen = Set<String>()
        return media.map(ChatMedia.init(attention:)).filter { seen.insert($0.src).inserted }
    }

    /// The file on the Mac this names: the path itself (`~` expanded), or the `path` of a `/api/media?path=` URL. Nil for
    /// a remote URL or a file served by another route (`isServed`).
    var localPath: String? {
        if isRemote || isServed { return nil }
        if src.hasPrefix("/api/media?") || src.hasPrefix("api/media?") {
            let q = URLComponents(string: src)?.queryItems?.first { $0.name == "path" }?.value
            return q.map { ($0 as NSString).expandingTildeInPath }
        }
        return (src as NSString).expandingTildeInPath
    }

    /// As the Needs-you media (`AttentionMedia`), so the phone fetches it the same way: a Mac file as the same-origin
    /// `/api/media?path=` URL, an `https://` URL as is. Nil for plain `http://` (not fetched) or an unusable path.
    var attention: AttentionMedia? {
        let kind = self.kind == .video ? "video" : "image"
        if isRemote { return src.lowercased().hasPrefix("https://") ? AttentionMedia(kind: kind, url: src, caption: caption) : nil }
        if isServed { return AttentionMedia(kind: kind, url: src, caption: caption) }
        guard let path = localPath, path.hasPrefix("/") else { return nil }
        // Like the server's `mediaUrl` (encodeURIComponent): `+` and `&` must not reach the query parser bare.
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.!~*'()")
        guard let q = path.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return AttentionMedia(kind: kind, url: "/api/media?path=" + q, caption: caption)
    }

    /// The path the agent wrote, when the server swapped it for its stored copy: the `from` of a
    /// `/api/media?path=<stored>&from=<original>` URL (server/src/media/chat-media.ts). Nil otherwise.
    var originalPath: String? {
        guard src.hasPrefix("/api/media?") || src.hasPrefix("api/media?") else { return nil }
        return URLComponents(string: src)?.queryItems?.first { $0.name == "from" }?.value
    }

    /// The small caption under the thumbnail: the alt text, else the path as the agent wrote it (home as `~`) or the URL.
    var caption: String {
        if !alt.isEmpty { return alt }
        // A stored copy of a web image (a private repo's PR screenshot, fetched by the server): its file name.
        if let o = originalPath, o.contains("://") { return fileName }
        guard let p = originalPath.map({ ($0 as NSString).expandingTildeInPath }) ?? localPath else { return src }
        let home = NSHomeDirectory()
        return p.hasPrefix(home + "/") ? "~" + p.dropFirst(home.count) : p
    }

    /// The file name, for the "no longer available" placeholder: of the original path, else the file or URL.
    var fileName: String {
        if let o = originalPath, o.contains("://"), let name = URLComponents(string: o)?.path.split(separator: "/").last {
            return name.removingPercentEncoding ?? String(name)
        }
        if let p = originalPath ?? localPath { return (p as NSString).lastPathComponent }
        let path = URLComponents(string: src)?.path ?? src
        let name = (path as NSString).lastPathComponent
        return name.isEmpty ? src : name
    }
}

/// A message split for drawing: text runs (markdown, drawn as before) and groups of consecutive media.
enum ChatMediaSegment: Hashable, Sendable {
    case text(String)
    case media([ChatMedia])
}

enum ChatMediaParser {
    static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic"]
    static let videoExtensions: Set<String> = ["mp4", "mov", "m4v", "webm"]
    private static let extAlternation = "png|jpe?g|gif|webp|heic|mp4|mov|m4v|webm"

    /// `![alt](src)` and `![alt](<src with spaces>)`, with an optional `"title"`.
    static let markdownImage = try! NSRegularExpression(
        pattern: #"!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^)\n]+?))(?:\s+"[^"\n]*")?\s*\)"#)
    /// `[text](target)`: a plain link, left alone (its target is not drawn).
    static let markdownLink = try! NSRegularExpression(pattern: #"(?<!!)\[[^\]\n]*\]\([^)\n]*\)"#)
    /// An http(s) URL whose path ends in a media extension (a query string after it is fine).
    static let mediaURL = try! NSRegularExpression(
        pattern: #"https?://[^\s<>()\[\]`"']+?\.(?:"# + extAlternation + #")(?:\?[^\s<>()\[\]`"']*)?(?=$|[\s<>()\[\]`"',;:!?]|\.(?:\s|$))"#,
        options: [.caseInsensitive])
    /// A bare absolute or `~/` path, spaces allowed (screenshot tools put spaces in names): from a `/` or `~/` at a word
    /// start to the nearest media extension. The same shape as `Links.imagePathPattern`, plus video.
    static let mediaPath = try! NSRegularExpression(
        pattern: #"(?:^|(?<=[\s"'(]))((?:~/|/)[^\n"'<>`]*?\.(?:"# + extAlternation + #"))(?=$|[\s"'),;:!?]|\.(?:\s|$))"#,
        options: [.caseInsensitive, .anchorsMatchLines])
    static let inlineCode = try! NSRegularExpression(pattern: #"`[^`\n]*`"#)

    /// The kind a path or URL's extension names (query and fragment ignored), or nil when it is not media.
    static func kind(of src: String) -> ChatMediaKind? {
        var s = src
        if src.contains("api/media?"), let path = URLComponents(string: src)?.queryItems?.first(where: { $0.name == "path" })?.value {
            s = path
        } else if src.contains("://"), let cut = src.firstIndex(where: { $0 == "?" || $0 == "#" }) {
            s = String(src[..<cut])
        }
        let ext = (s as NSString).pathExtension.lowercased()
        if imageExtensions.contains(ext) { return .image }
        if videoExtensions.contains(ext) { return .video }
        return nil
    }

    /// Every media item in the text, in order, each once.
    static func media(in text: String, exists: ((String) -> Bool)? = nil) -> [ChatMedia] {
        segments(text, exists: exists).flatMap { seg -> [ChatMedia] in
            if case .media(let m) = seg { return m } else { return [] }
        }
    }

    /// Fast check before any regex: most messages name no media at all.
    static func mightContainMedia(_ text: String) -> Bool {
        if text.contains("![") { return true }
        let lower = text.lowercased()
        return (imageExtensions.union(videoExtensions)).contains { lower.contains("." + $0) }
    }

    /// The text split into text runs and media groups, in reading order.
    ///
    /// - A line that is nothing but media (and bullets, punctuation, whitespace) becomes the media.
    /// - Any other line keeps its text, with markdown images taken out (their alt text is the caption) and bare paths and
    ///   URLs left in as links, and its media follow it.
    /// - `exists` filters bare local paths (the Mac checks the disk, so a path written in prose that isn't a real file
    ///   stays text). Markdown images are always drawn: the agent meant a picture, and a missing one shows as such.
    static func segments(_ text: String, exists: ((String) -> Bool)? = nil) -> [ChatMediaSegment] {
        guard mightContainMedia(text) else { return [.text(text)] }
        var out: [ChatMediaSegment] = []
        var lines: [String] = []
        var group: [ChatMedia] = []
        var seen = Set<String>()
        var fence: String?

        func flushText() {
            let t = lines.joined(separator: "\n")
            lines = []
            if !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append(.text(t)) }
        }
        func flushGroup() {
            if !group.isEmpty { out.append(.media(group)); group = [] }
        }

        for line in text.components(separatedBy: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            // Fenced code: kept exactly, nothing inside is media.
            if let f = fence {
                lines.append(line)
                if trimmed.hasPrefix(f) { fence = nil }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flushGroup()
                fence = String(trimmed.prefix(3))
                lines.append(line)
                continue
            }
            // A blank line between two media keeps them in one group.
            if trimmed.isEmpty {
                if group.isEmpty { lines.append(line) }
                continue
            }

            let found = scan(line, exists: exists)
            if found.isEmpty {
                flushGroup()
                lines.append(line)
                continue
            }
            // What the line says without its media.
            let rest = NSMutableString(string: line)
            for f in found.sorted(by: { $0.range.location > $1.range.location }) { rest.replaceCharacters(in: f.range, with: "") }
            let leftover = (rest as String).trimmingCharacters(in: CharacterSet.whitespaces.union(.punctuationCharacters).union(.symbols))
                .replacingOccurrences(of: #"^(?:[-*+•]|\d+[.)])\s*"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: CharacterSet.whitespaces.union(.punctuationCharacters))
            let items = found.compactMap { f -> ChatMedia? in seen.insert(f.media.src).inserted ? f.media : nil }
            if leftover.isEmpty {
                flushText()
                group.append(contentsOf: items)
            } else {
                // Keep the words; markdown images come out of them, bare paths and URLs stay as links.
                let kept = NSMutableString(string: line)
                for f in found.sorted(by: { $0.range.location > $1.range.location }) where f.markdown {
                    kept.replaceCharacters(in: f.range, with: "")
                }
                flushGroup()
                lines.append((kept as String).replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
                    .replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression))
                flushText()
                group.append(contentsOf: items)
            }
        }
        flushGroup()
        flushText()
        return out.isEmpty ? [.text(text)] : out
    }

    /// The text with the bare paths and URLs of `media` taken out (your own message: the previews show instead of long
    /// paths), whitespace tidied. Markdown images are already out of the text segments.
    static func removingBare(_ text: String, _ media: [ChatMedia]) -> String {
        var t = text
        for m in media where m.alt.isEmpty { t = t.replacingOccurrences(of: m.src, with: "") }
        return t.replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s*:\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private struct Found { var media: ChatMedia; var range: NSRange; var markdown: Bool }

    /// The media on one line, in order, outside inline code and plain markdown links.
    private static func scan(_ line: String, exists: ((String) -> Bool)?) -> [Found] {
        let ns = line as NSString
        let all = NSRange(location: 0, length: ns.length)
        var blocked = inlineCode.matches(in: line, range: all).map(\.range)
        var out: [Found] = []
        func free(_ r: NSRange) -> Bool { !blocked.contains { NSIntersectionRange($0, r).length > 0 } }

        for m in markdownImage.matches(in: line, range: all) where free(m.range) {
            let srcRange = m.range(at: 2).location != NSNotFound ? m.range(at: 2) : m.range(at: 3)
            let src = ns.substring(with: srcRange).trimmingCharacters(in: .whitespaces)
            let alt = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
            blocked.append(m.range)
            // A markdown image with no media extension (a badge, say) is still an image when it is a URL.
            guard let kind = kind(of: src) ?? ((src.hasPrefix("http") || src.contains("api/media?")) ? .image : nil) else { continue }
            out.append(Found(media: ChatMedia(src: src, alt: alt, kind: kind), range: m.range, markdown: true))
        }
        blocked += markdownLink.matches(in: line, range: all).map(\.range).filter(free)
        for m in mediaURL.matches(in: line, range: all) where free(m.range) {
            let src = ns.substring(with: m.range)
            blocked.append(m.range)
            if let kind = kind(of: src) { out.append(Found(media: ChatMedia(src: src, alt: "", kind: kind), range: m.range, markdown: false)) }
        }
        for m in mediaPath.matches(in: line, range: all) where free(m.range(at: 1)) {
            let r = m.range(at: 1)
            let src = ns.substring(with: r)
            // Not the path part of a URL (`https://host/x.png` is matched above; `//x` is never a file).
            if src.hasPrefix("//") { continue }
            if let exists, !exists((src as NSString).expandingTildeInPath) { continue }
            if let kind = kind(of: src) { out.append(Found(media: ChatMedia(src: src, alt: "", kind: kind), range: r, markdown: false)) }
        }
        return out.sorted { $0.range.location < $1.range.location }
    }
}
