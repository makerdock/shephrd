import Foundation

/// Where a PR's whiteboard.build board lives: `https://app.whiteboard.build/<owner>/<repo>/pull/<n>`. One pure helper,
/// so every PR card builds the link the same way. It never lowercases or rewrites the slug (dots, dashes and case stay),
/// and it returns nil rather than guess when the repo isn't exactly `owner/name` or the number is missing.
enum WhiteboardLink {
    static let host = "app.whiteboard.build"

    /// The tooltip: what the button opens, since the name alone says nothing.
    static let help = "Open board: Whiteboard (whiteboard.build) turns this PR into an interactive walkthrough with diagrams that link to the code. Opens in your browser."

    /// `repo` is `owner/name`; `number` the PR number.
    static func board(repo: String?, number: Int?) -> URL? {
        guard let repo, let number, number > 0 else { return nil }
        let parts = repo.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy(isSlug) else { return nil }
        var c = URLComponents()
        c.scheme = "https"
        c.host = host
        c.path = "/\(parts[0])/\(parts[1])/pull/\(number)"
        return c.url
    }

    /// The same, from a card that has only the PR's GitHub URL (`PRRef.parse` reads `github.com/<owner>/<name>/pull/<n>`).
    static func board(prURL: String) -> URL? {
        PRRef.parse(prURL).flatMap { board(repo: $0.repo, number: $0.number) }
    }

    /// The repo and number a card knows, else its URL.
    static func board(repo: String?, number: Int?, prURL: String) -> URL? {
        board(repo: repo, number: number) ?? board(prURL: prURL)
    }

    /// GitHub's own charset for an owner or repo name: letters, digits, `.`, `-`, `_`; never empty, `.` or `..`.
    private static func isSlug(_ s: Substring) -> Bool {
        !s.isEmpty && s != "." && s != ".." && s.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }
    }
}
