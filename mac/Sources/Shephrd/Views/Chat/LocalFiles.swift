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

    /// A path from a `/` or `~/` at a word start to the nearest extension: the same shape as `Links.imagePathPattern`
    /// and the server's `imagePathsIn`, so a CleanShot path with spaces (`…/CleanShot 2026-12-05 at 10.21.31@2x.png`)
    /// is one match, and any extension.
    static let pattern = try! NSRegularExpression(
        pattern: #"(?:^|(?<=[\s"'(]))((?:~/|/)[^\n"'<>]*?\.[A-Za-z0-9]{1,10})(?=$|[\s"'),;:!?]|\.(?:\s|$))"#,
        options: [.anchorsMatchLines])

    /// The server's own uploads (`<dataDir>/uploads/<workspace>/<id>.<ext>`): never sent back, even with the server
    /// on this Mac under another connection.
    static let uploaded = try! NSRegularExpression(pattern: #"/uploads/[^/]+/[0-9a-f]{16}\.(?:png|jpg|txt)$"#)

    /// The local files `text` names, each once, in order. `isFile` is the disk (a seam for tests).
    static func find(in text: String, isFile: (String) -> Bool = isRegularFile) -> [Found] {
        // A large paste is offloaded before it gets here; this keeps a huge text from being walked on every keystroke.
        guard text.utf16.count <= 20_000, text.contains("/") else { return [] }
        let ns = text as NSString
        var out: [Found] = []
        for m in pattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let raw = ns.substring(with: m.range(at: 1))
            let path = (raw as NSString).expandingTildeInPath
            guard uploaded.firstMatch(in: path, range: NSRange(location: 0, length: (path as NSString).length)) == nil,
                  !out.contains(where: { $0.raw == raw }), isFile(path) else { continue }
            out.append(Found(raw: raw, path: path))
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
