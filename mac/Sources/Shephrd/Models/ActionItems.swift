import Foundation

// The Overview's Action items card: the Codable mirror of `ActionItemsSummary` in packages/shared (`actionItems.ts`), from
// `GET /api/action-items`, `POST /api/action-items/refresh`, the item actions and the SSE `action-items` event. The to-dos
// for you that Shephrd pulled out of Granola meetings and Wispr Flow dictation; only the extracted lines are kept.
// Mac only for now: the phone has no Action items card (the routes are not on the LAN allowlist).

struct ActionItemsSummary: Codable, Hashable, Sendable {
    @DefaultEmpty var sources: [ActionItemSourceStatus] = []
    var refreshing: Bool = false
    /// Newest first; dismissed items are already left out.
    @DefaultEmpty var items: [ActionItem] = []

    func status(_ source: String) -> ActionItemSourceStatus? { sources.first { $0.source == source } }

    /// Whether the Overview shows the card: only when there is something to act on (no "all clear" filler, and no
    /// nagging to set up an app you may not use: Settings → Apps has the set-up).
    var showsCard: Bool { !items.isEmpty }

    var errors: [String] { sources.compactMap { $0.state == "error" ? $0.error : nil } }

    func replacing(_ id: String, with item: ActionItem?) -> ActionItemsSummary {
        var s = self
        if let item { s.items = items.map { $0.id == id ? item : $0 } } else { s.items = items.filter { $0.id != id } }
        return s
    }

    /// Made-up items for screenshots (`--render-overview`, demo mode): two from a meeting, two from dictation, one in progress.
    static func demo(now: Date = Date()) -> ActionItemsSummary {
        let nowMs = now.timeIntervalSince1970 * 1000
        func ago(_ minutes: Double) -> Double { nowMs - minutes * 60_000 }
        return ActionItemsSummary(
            sources: [ActionItemSourceStatus(source: "granola", state: "ready", lastAt: ago(4), error: nil),
                      ActionItemSourceStatus(source: "wispr", state: "ready", lastAt: ago(9), error: nil)],
            refreshing: false,
            items: [
                ActionItem(id: "granola:demo:0", source: "granola", summary: "Send Maya the pricing deck by Friday", title: "Pricing sync with Maya", at: ago(35), work: nil),
                ActionItem(id: "wispr:demo:0", source: "wispr", summary: "Email the landlord about the lease renewal", title: "Dictation", at: ago(80), work: nil),
                ActionItem(id: "granola:demo:1", source: "granola", summary: "Follow up with legal about the DPA", title: "Pricing sync with Maya", at: ago(35),
                           work: ActionItemWork(workspaceId: "demo", requestId: "req_demo", at: ago(20), status: "in-progress", orchestratorId: nil, paneId: nil, sessionLabel: "Chase the DPA")),
                ActionItem(id: "wispr:demo:1", source: "wispr", summary: "Book the dentist before the end of the month", title: "Dictation", at: ago(200), work: nil),
            ])
    }
}

struct ActionItemSourceStatus: Codable, Hashable, Sendable {
    /// `granola` or `wispr`.
    var source: String
    /// `ready`, `not-configured`, `error`.
    var state: String
    var lastAt: Double?
    var error: String?
}

struct ActionItem: Codable, Hashable, Sendable, Identifiable {
    var id: String
    /// `granola` or `wispr`.
    var source: String
    var summary: String
    /// The meeting's title, or "Dictation".
    var title: String
    var at: Double
    var work: ActionItemWork?

    var sourceLabel: String { source == "granola" ? "Granola" : "Wispr" }
    var sourceSymbol: String { source == "granola" ? "person.2.wave.2" : "waveform" }
    /// "Pricing sync with Maya · 35m", "Dictation · 1h".
    var detail: String { "\(title) · \(Fmt.ago(at))" }
    var accessibilityText: String {
        var parts = ["\(sourceLabel): \(summary)", detail]
        if let work { parts.append(work.statusLabel) }
        return parts.joined(separator: ", ")
    }
}

struct ActionItemWork: Codable, Hashable, Sendable {
    var workspaceId: String
    var requestId: String
    var at: Double
    var status: String
    var orchestratorId: String?
    var paneId: String?
    var sessionLabel: String?

    var statusLabel: String {
        switch status {
        case "in-progress": "In progress"
        case "review": "In review"
        case "done": "Done"
        case "cancelled": "Cancelled"
        default: "Sent"
        }
    }

    var isFinished: Bool { status == "done" || status == "cancelled" }
}

struct ActionItemResult: Decodable, Sendable {
    var ok: Bool
    var requestId: String?
    var summary: ActionItemsSummary
}

struct ActionItemWorkRequest: Encodable, Sendable {
    var workspaceId: String
}

/// One dictation sent to `POST /api/action-items/wispr/ingest`.
struct WisprEntry: Codable, Hashable, Sendable {
    var id: String
    var at: Double
    var text: String
}

struct WisprIngestRequest: Encodable, Sendable {
    var entries: [WisprEntry]
}

struct WisprIngestResult: Decodable, Sendable {
    var ok: Bool
    var accepted: Int
    var items: Int
}
