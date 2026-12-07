import Foundation
import Observation

/// What Dev mode shows of this app (Views/Dev): its own log lines and the HTTP calls it made, both in memory, newest
/// last, and capped. Nothing here is a request or response body: a call is its method, path (no query), status, time and
/// the id the server logged it under (`X-Request-Id`), and the words of any error pass through `DevRedact` first.
@MainActor
@Observable
final class DevTrace {
    static let shared = DevTrace()

    struct Line: Identifiable, Hashable, Sendable {
        let id: Int
        let at: Date
        let level: DevLogLevel
        let text: String
    }

    /// One call to the server, written when it ends. `id` is the `X-Request-Id` the server tagged its own lines with.
    struct Request: Identifiable, Hashable, Sendable {
        let id: String
        let at: Date
        let method: String
        let path: String
        /// nil when there was no answer (the server was unreachable, the call timed out).
        let status: Int?
        let ms: Double
        let error: String?
        /// A long-lived stream (`/events`), not a call: it has no latency to speak of.
        var isStream = false

        var failed: Bool { error != nil || status.map { $0 >= 400 } ?? true }
    }

    static let maxLines = 5000
    static let maxRequests = 1000
    static let maxLineLength = 2000

    private(set) var lines: [Line] = []
    private(set) var requests: [Request] = []
    @ObservationIgnored private var counter = 0

    func append(_ level: DevLogLevel, _ text: String, at: Date = Date()) {
        counter += 1
        let clean = DevRedact.scrub(text)
        let cut = clean.count > Self.maxLineLength ? String(clean.prefix(Self.maxLineLength)) + "…" : clean
        lines.append(Line(id: counter, at: at, level: level, text: cut))
        // Trimmed in chunks: dropping one line per append would move the whole ring each time.
        if lines.count > Self.maxLines + Self.maxLines / 10 { lines.removeFirst(lines.count - Self.maxLines) }
    }

    func append(_ request: Request) {
        requests.append(request)
        if requests.count > Self.maxRequests + Self.maxRequests / 10 { requests.removeFirst(requests.count - Self.maxRequests) }
    }

    func clear() { lines.removeAll(); requests.removeAll() }

    // Callable from any thread (the API client is not main-actor): they hop to the main actor.
    nonisolated static func log(_ level: DevLogLevel, _ text: String) {
        let at = Date()
        Task { @MainActor in shared.append(level, text, at: at) }
    }

    nonisolated static func record(id: String, method: String, path: String, status: Int?, ms: Double, error: String?, isStream: Bool = false) {
        // The Server logs tab polls its route every second: that is not worth a row each, unless it failed.
        if path.hasPrefix("/dev/logs") && error == nil && (status ?? 0) < 400 { return }
        let at = Date()
        let request = Request(id: id, at: at, method: method, path: path, status: status, ms: ms,
                              error: error.map { DevRedact.scrub($0) }, isStream: isStream)
        Task { @MainActor in
            shared.append(request)
            if request.failed {
                shared.append(.error, "\(method) \(path) → \(status.map(String.init) ?? "no answer") in \(Int(ms)) ms (request \(id))\(error.map { " — \($0)" } ?? "")", at: at)
            }
        }
    }

    /// A fresh request id: what goes in `X-Request-Id` (the server accepts 6–64 of `[A-Za-z0-9._-]`).
    nonisolated static func newRequestId() -> String { "mac-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12).lowercased() }
}

/// Removes what looks like a secret from text before the app keeps it: bearer tokens, API keys, `key=value` credentials.
enum DevRedact {
    static let mark = "[redacted]"

    private static let rules: [NSRegularExpression] = [
        #"(?i)bearer\s+[A-Za-z0-9._~+/=-]{8,}"#,
        #"\bsk-[A-Za-z0-9_-]{10,}"#,
        #"\bgh[pousr]_[A-Za-z0-9]{16,}"#,
        #"\bxox[abprs]-[A-Za-z0-9-]{10,}"#,
        #"\bAKIA[0-9A-Z]{16}\b"#,
        #"(?i)\b(token|secret|password|passwd|api[_-]?key|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}"#,
    ].compactMap { try? NSRegularExpression(pattern: $0) }

    static func scrub(_ text: String) -> String {
        var out = text
        for rule in rules {
            let range = NSRange(out.startIndex..., in: out)
            // Keep the name in `token=…` (group 1 and 2) so the line still says what was there.
            let template = rule.numberOfCaptureGroups >= 2 ? "$1$2\(mark)" : mark
            out = rule.stringByReplacingMatches(in: out, range: range, withTemplate: template)
        }
        return out
    }
}
