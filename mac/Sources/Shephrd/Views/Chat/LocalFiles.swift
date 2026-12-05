import Foundation

/// Files on this Mac named in the composer's text, for a server on another machine (`AppStore.isRemote`): a screenshot
/// dropped on the field (the field editor types its path), a path pasted from CleanShot or Finder, one typed. The remote
/// server and its agents can't read this Mac's disk, so each is uploaded (`POST /workspaces/:id/uploads`) and its path
/// in the text is replaced by the server's copy, which the server then hands the agent as an image (`imageBlocks`).
/// With a server on this Mac nothing changes: a local path is readable there.
enum LocalFiles {
    struct Found: Equatable {
        /// As written in the text (`~/…` stays `~/…`).
        let raw: String
        /// The absolute path on this Mac.
        let path: String
    }

    /// Where a path can start: `/`, `~/` or `file:///` at a word start (the text's start, or after a space, quote, bracket).
    static let start = try! NSRegularExpression(
        pattern: #"(?:^|(?<=[\s"'`(<\[]))(?:file://(?:localhost)?(?=/)|~/|/)"#, options: [.anchorsMatchLines])

    /// Where a path can end: an extension followed by the end of the region, a space or a closing mark. A name with
    /// dots and spaces in it (`Screenshot 2026-12-05 at 5.30.12 PM.png`, CleanShot's `at 10.21.31@2x.png`) has several;
    /// `find` tries the longest first, so the first one that is a file on disk wins.
    static let ending = try! NSRegularExpression(
        pattern: #"\.[A-Za-z0-9]{1,10}(?=$|[\s"'`),;:!?\]>]|\.(?:\s|$))"#, options: [.anchorsMatchLines])

    /// The server's own uploads (`<dataDir>/uploads/<workspace>/<id>.<ext>`): never sent back, even with the server
    /// on this Mac under another connection.
    static let uploaded = try! NSRegularExpression(pattern: #"/uploads/[^/]+/[0-9a-f]{16}\.(?:png|jpg|txt)$"#)

    /// The path a written form names: a `file://` URL decoded, a Terminal drag's `\ ` escapes undone, `~` expanded.
    static func decode(_ raw: String) -> String {
        var p = raw
        if p.hasPrefix("file://") {
            p = String(p.dropFirst("file://".count))
            if p.hasPrefix("localhost") { p = String(p.dropFirst("localhost".count)) }
            p = p.removingPercentEncoding ?? p
        } else if p.contains("\\") {
            p = p.replacingOccurrences(of: #"\\(.)"#, with: "$1", options: .regularExpression)
        }
        return (p as NSString).expandingTildeInPath
    }

    /// The spellings of a path to look for: as written, and with the NARROW NO-BREAK SPACE macOS puts before AM/PM in a
    /// screenshot's name, which a paste through many apps turns into a plain space.
    static func spellings(_ path: String) -> [String] {
        let fixed = path.replacingOccurrences(of: #" (?=[AP]M\.[A-Za-z0-9]+$)"#, with: "\u{202F}", options: .regularExpression)
        return fixed == path ? [path] : [path, fixed]
    }

    /// The local files `text` names, each once, in order. `isFile` is the disk (a seam for tests).
    static func find(in text: String, isFile: (String) -> Bool = isRegularFile) -> [Found] {
        // A large paste is offloaded before it gets here; this keeps a huge text from being walked on every keystroke.
        guard text.utf16.count <= 20_000, text.contains("/") else { return [] }
        let ns = text as NSString
        var out: [Found] = []
        var consumed = 0
        for m in start.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let s = m.range.location
            guard s >= consumed else { continue }
            let newline = ns.range(of: "\n", range: NSRange(location: s, length: ns.length - s)).location
            let lineEnd = newline == NSNotFound ? ns.length : newline
            let region = NSRange(location: s, length: lineEnd - s)
            var ends = ending.matches(in: text, range: region).map { $0.range.location + $0.range.length }
            // Inside quotes a name may end in anything (`'/x/My Mac/notes'`).
            if s > 0, let q = ["\"", "'", "`"].first(where: { ns.substring(with: NSRange(location: s - 1, length: 1)) == $0 }) {
                var from = s
                while case let r = ns.range(of: q, range: NSRange(location: from, length: lineEnd - from)), r.location != NSNotFound {
                    ends.append(r.location)
                    from = r.location + 1
                }
            }
            for e in ends.sorted(by: >).prefix(24) where e > s + 1 {
                let raw = ns.substring(with: NSRange(location: s, length: e - s))
                let decoded = decode(raw)
                guard uploaded.firstMatch(in: decoded, range: NSRange(location: 0, length: (decoded as NSString).length)) == nil,
                      let path = spellings(decoded).first(where: isFile) else { continue }
                consumed = e
                if !out.contains(where: { $0.raw == raw }) { out.append(Found(raw: raw, path: path)) }
                break
            }
        }
        return out
    }

    static func isRegularFile(_ path: String) -> Bool {
        var dir: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &dir) && !dir.boolValue
    }

    /// What uploads for one file: an image (png, jpeg, heic, webp as they are; other images as PNG), or a UTF-8 text
    /// file as `text/plain`. Anything else can't go: the server takes images and text only.
    static func payload(_ path: String) -> Result<(Data, String), PayloadError> {
        let url = URL(fileURLWithPath: path)
        if let image = DroppedImages.file(url) { return .success(image) }
        guard let size = (try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? Int else { return .failure(.unreadable) }
        guard size <= maxBytes else { return .failure(.tooLarge) }
        guard let data = try? Data(contentsOf: url) else { return .failure(.unreadable) }
        guard !data.isEmpty, String(data: data, encoding: .utf8) != nil else { return .failure(.notImageOrText) }
        return .success((data, "text/plain"))
    }

    /// The server's `MAX_UPLOAD_BYTES`.
    static let maxBytes = 15 * 1024 * 1024

    enum PayloadError: Error, Equatable {
        case unreadable, tooLarge, notImageOrText
        var message: String {
            switch self {
            case .unreadable: return "this Mac can't read it"
            case .tooLarge: return "it's over 15 MB"
            case .notImageOrText: return "only images and text files can go to a remote server"
            }
        }
    }

    /// `text` with `raw` replaced by `with`; nil when `raw` is no longer in it (you deleted or edited it).
    static func replacing(_ raw: String, with replacement: String, in text: String) -> String? {
        guard let r = text.range(of: raw) else { return nil }
        var t = text
        t.replaceSubrange(r, with: replacement)
        return t
    }

    /// `text` without `raw`, whitespace tidied, for Remove.
    static func removing(_ raw: String, from text: String) -> String {
        (replacing(raw, with: "", in: text) ?? text)
            .replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// One local file in the composer on its way to the server.
struct LocalUpload: Identifiable, Equatable {
    let id = UUID()
    let found: LocalFiles.Found
    /// Why it didn't upload; nil while uploading.
    var failure: String?
    var name: String { (found.path as NSString).lastPathComponent }
}
