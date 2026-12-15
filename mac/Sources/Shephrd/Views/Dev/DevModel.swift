import AppKit
import Foundation
import Observation

/// The Dev screen's tabs.
enum DevTab: String, CaseIterable, Identifiable, Sendable {
    case app = "App logs"
    case requests = "Requests"
    case server = "Server logs"

    var id: String { rawValue }
}

/// Filtering shared by the three tabs: a minimum level, a search over the text, and (Server logs) one request id.
enum DevFilter {
    static func matches(level: DevLogLevel, text: String, requestId: String? = nil, minimum: DevLogLevel?, query: String, request: String? = nil) -> Bool {
        if let minimum, level < minimum { return false }
        if let request, !request.isEmpty, requestId != request, !text.contains(request) { return false }
        let q = query.trimmingCharacters(in: .whitespaces)
        return q.isEmpty || text.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    }

    static func matches(_ r: DevTrace.Request, failuresOnly: Bool, query: String) -> Bool {
        if failuresOnly && !r.failed { return false }
        let q = query.trimmingCharacters(in: .whitespaces)
        if q.isEmpty { return true }
        let hay = "\(r.method) \(r.path) \(r.status.map(String.init) ?? "") \(r.id) \(r.error ?? "")"
        return hay.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    }
}

/// A live tail of the server's log (`GET /api/dev/logs`), polled every second while the tab is open and not paused.
/// Read-only; the server redacted every line. A server that restarted starts its numbering again, which shows here as
/// a `next` below what was last seen: the tail starts over from the new buffer.
@MainActor
@Observable
final class ServerLogTail {
    static let cap = 5000

    private(set) var entries: [DevLogEntry] = []
    /// Why the log can't be read (an older server, a phone-scoped pairing, no connection); nil while it works.
    private(set) var error: String?
    /// The server's buffer dropped lines before the tail caught up.
    private(set) var gap = false
    /// How many times the server restarted while this was open.
    private(set) var restarts = 0
    var paused = false

    @ObservationIgnored private var last: Int?
    @ObservationIgnored private var task: Task<Void, Never>?

    init(entries: [DevLogEntry] = []) {
        self.entries = entries
        self.last = entries.last?.seq
    }

    func start(api: APIClient) {
        guard task == nil else { return }
        task = Task { [weak self] in
            while !Task.isCancelled {
                if let self, !self.paused { await self.poll(api) }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    func stop() { task?.cancel(); task = nil }

    func poll(_ api: APIClient) async {
        do {
            merge(try await api.devLogs(since: last, level: nil, q: "", requestId: nil, limit: 1000))
            error = nil
        } catch APIClient.APIError.http(let status, _) where status == 404 || status == 403 {
            error = "This server doesn't share its log with this app. It may be on an older version, or paired as a phone."
        } catch {
            self.error = error.localizedDescription
        }
    }

    func merge(_ page: DevLogPage) {
        if let last, page.next < last {
            // The server restarted: its numbering started over.
            entries.removeAll()
            self.last = nil
            restarts += 1
            return
        }
        gap = gap || page.gap
        entries.append(contentsOf: page.entries)
        if entries.count > Self.cap { entries.removeFirst(entries.count - Self.cap) }
        last = page.next
    }

    func clear() { entries.removeAll() }
}

/// The log as plain text, for the tabs' "Copy all" and a row's "Copy line": one line per row, in the order shown, the
/// same columns as the screen (time, level or method, text), so a paste reads like the window.
enum DevText {
    static let time: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss.SSS"
        return f
    }()

    static func line(at: Date, level: DevLogLevel, text: String, requestId: String? = nil) -> String {
        "\(time.string(from: at)) \(level.tag) \(text)" + (requestId.map { " (request \($0))" } ?? "")
    }

    static func line(_ r: DevTrace.Request) -> String {
        let took = r.isStream ? "stream" : "\(Int(r.ms)) ms"
        return "\(time.string(from: r.at)) \(r.method) \(r.path) \(r.status.map(String.init) ?? "no answer") \(took) \(r.id)" + (r.error.map { " — \($0)" } ?? "")
    }

    @MainActor static func copy(_ lines: [String]) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(lines.joined(separator: "\n"), forType: .string)
    }
}
