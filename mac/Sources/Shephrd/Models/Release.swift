import Foundation

// Swift mirror of packages/shared/src/release.ts (docs/API.md "App releases"), plus the GitHub REST shape the app reads
// itself while the repo is public, and the version rules. Nothing here holds a token.

/// `MAJOR.MINOR.PATCH` with an optional `-pre` tail; a leading `v` is allowed. Release > pre-release of the same triple.
struct SemVer: Hashable, Comparable, CustomStringConvertible, Sendable {
    var major: Int, minor: Int, patch: Int
    var pre: [String]

    init?(_ text: String) {
        var s = text.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("v") { s.removeFirst() }
        if let plus = s.firstIndex(of: "+") { s = String(s[..<plus]) }
        var tail = ""
        if let dash = s.firstIndex(of: "-") { tail = String(s[s.index(after: dash)...]); s = String(s[..<dash]) }
        let parts = s.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard parts.count == 3, let a = parts[0], let b = parts[1], let c = parts[2], a >= 0, b >= 0, c >= 0 else { return nil }
        major = a; minor = b; patch = c
        pre = tail.isEmpty ? [] : tail.split(separator: ".").map(String.init)
    }

    var description: String { "\(major).\(minor).\(patch)" + (pre.isEmpty ? "" : "-" + pre.joined(separator: ".")) }

    static func < (l: SemVer, r: SemVer) -> Bool {
        if (l.major, l.minor, l.patch) != (r.major, r.minor, r.patch) { return (l.major, l.minor, l.patch) < (r.major, r.minor, r.patch) }
        if l.pre.isEmpty || r.pre.isEmpty { return !l.pre.isEmpty && r.pre.isEmpty }
        for (a, b) in zip(l.pre, r.pre) where a != b {
            switch (Int(a), Int(b)) {
            case let (x?, y?): return x < y
            case (_?, nil): return true
            case (nil, _?): return false
            default: return a < b
            }
        }
        return l.pre.count < r.pre.count
    }
}

struct ReleaseAsset: Codable, Hashable, Sendable {
    var id: Int
    var name: String
    var size: Int
    /// The public download address; a private repo refuses it without a login.
    var url: String
}

struct ReleaseInfo: Codable, Hashable, Sendable {
    var tag: String
    var version: String
    var name: String
    var notes: String
    var publishedAt: String?
    var url: String
    var assets: [ReleaseAsset]

    /// The app: `Shephrd-<version>.zip`, never the dSYMs.
    var zip: ReleaseAsset? { assets.first { $0.name.hasPrefix("Shephrd-") && $0.name.hasSuffix(".zip") && !$0.name.contains("dSYM") } }
    /// `<zip name>.sha256`.
    var checksum: ReleaseAsset? { zip.flatMap { z in assets.first { $0.name == z.name + ".sha256" } } }

    var semver: SemVer? { SemVer(version) }
    var published: Date? { publishedAt.flatMap { ISO8601DateFormatter().date(from: $0) } }

    /// Newer than `running`, which may be a dev build (`0.2.0-dev` is older than `0.2.0`).
    func isNewer(than running: String) -> Bool {
        guard let mine = SemVer(running), let theirs = semver else { return false }
        return theirs > mine
    }

    /// GitHub's REST answer for a release (`GET /repos/:repo/releases/latest`), cut down the way the server does
    /// (`parseRelease`): nil for a draft, a pre-release, or a tag that isn't `vX.Y.Z`.
    static func fromGitHub(_ data: Data) -> ReleaseInfo? {
        struct Raw: Decodable {
            struct Asset: Decodable { var id: Int?; var name: String?; var size: Int?; var browser_download_url: String? }
            var tag_name: String?; var name: String?; var body: String?; var draft: Bool?; var prerelease: Bool?
            var published_at: String?; var html_url: String?; var assets: [Asset]?
        }
        guard let raw = try? JSONDecoder().decode(Raw.self, from: data), let tag = raw.tag_name,
              tag.range(of: #"^v\d+\.\d+\.\d+$"#, options: .regularExpression) != nil, raw.draft != true, raw.prerelease != true else { return nil }
        let assets = (raw.assets ?? []).compactMap { a -> ReleaseAsset? in
            guard let id = a.id, id != 0, let name = a.name, !name.isEmpty else { return nil }
            return ReleaseAsset(id: id, name: name, size: a.size ?? 0, url: a.browser_download_url ?? "")
        }
        return ReleaseInfo(tag: tag, version: String(tag.dropFirst()), name: raw.name.flatMap { $0.isEmpty ? nil : $0 } ?? tag, notes: raw.body ?? "",
                           publishedAt: raw.published_at, url: raw.html_url ?? "", assets: assets)
    }

    /// The notes as plain lines for Settings: headings and the "Full Changelog" footer GitHub adds are dropped, `* ` becomes `• `.
    var notesLines: [String] {
        notes.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.hasPrefix("#") && !$0.hasPrefix("**Full Changelog**") && !$0.hasPrefix("<!--") }
            .map { $0.hasPrefix("* ") || $0.hasPrefix("- ") ? "• " + $0.dropFirst(2) : $0 }
    }
}

/// `GET /api/releases/latest`.
struct LatestRelease: Codable, Sendable { var release: ReleaseInfo? }

/// `GET /api/releases/assets/:id/url`.
struct ReleaseDownload: Codable, Sendable {
    var url: String
    var expiresInSeconds: Int
}

/// What this app says it is: the `VERSION` file, the build number and the commit `bundle.sh` stamped.
enum AppVersion {
    static func display(version: String, build: String?, commit: String?) -> String {
        let extras = [build, commit.map { String($0.prefix(7)) + ($0.hasSuffix("-dirty") ? " (edited)" : "") }].compactMap { $0 }
        return extras.isEmpty ? version : "\(version) (\(extras.joined(separator: ", ")))"
    }
}
