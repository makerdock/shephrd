import Foundation

// The Overview's Slack card: the Codable mirror of `SlackSummary` in packages/shared (`slack.ts`), from
// `GET /api/slack-summary`, `POST /api/slack-summary/refresh`, the item actions (`/items/:id/work`, `/items/:id/dismiss`)
// and the SSE `slack-summary` event. Foundation only: the iPhone app compiles this file as-is (mobile/project.yml).

/// The triage list: bug reports, feature requests and asks for you in your Slack since the window's start, newest first.
struct SlackSummary: Codable, Hashable, Sendable {
    /// `ready`, `no-composio` (no Composio key), `not-connected` (Slack isn't connected), `error`.
    var state: String
    /// The earlier of local midnight today and 12 hours ago (ms epoch).
    var windowStart: Double
    /// When it was read from Slack (ms epoch), nil before the first read.
    var generatedAt: Double?
    /// A refresh is running; a `slack-summary` event follows.
    var refreshing: Bool = false
    /// `model`, or `facts` (picked by keywords: the triage model didn't answer).
    var source: String?
    /// Newest first; dismissed items are already left out.
    @DefaultEmpty var items: [SlackTriageItem] = []
    var error: String?
    var team: String?

    var isReady: Bool { state == "ready" }
    var needsComposio: Bool { state == "no-composio" }
    var needsSlack: Bool { state == "not-connected" }
    var isError: Bool { state == "error" }

    /// Whether the Overview shows the card at all: when there is something to triage, or Slack still has to be set up.
    /// Nothing actionable (or nothing read yet) hides it: no "all clear" filler.
    var showsCard: Bool { needsComposio || needsSlack || !items.isEmpty }

    /// "Since midnight", "Since 9:00 PM yesterday": the window as the card's subtitle.
    func windowLabel(now: Date = Date(), calendar: Calendar = .current) -> String {
        SlackSummary.windowLabel(start: Date(timeIntervalSince1970: windowStart / 1000), now: now, calendar: calendar)
    }

    /// The list with one item replaced (an optimistic "Work on it") or removed (Dismiss).
    func replacing(_ id: String, with item: SlackTriageItem?) -> SlackSummary {
        var s = self
        if let item { s.items = items.map { $0.id == id ? item : $0 } } else { s.items = items.filter { $0.id != id } }
        return s
    }

    /// A made-up list (no real Slack content) for screenshots: the Mac's `--render-overview` and the phone's
    /// `-slackFixture`: a bug, a feature request, an ask in a DM and one already being worked on, newest first.
    static func demo(now: Date = Date()) -> SlackSummary {
        let nowMs = now.timeIntervalSince1970 * 1000
        func ago(_ minutes: Double) -> Double { nowMs - minutes * 60_000 }
        let link = "https://demo.slack.com/archives/"
        func item(_ id: String, _ kind: String, _ who: String, _ channel: String, _ summary: String, _ minutes: Double,
                  channelKind: String = "channel", messages: Int = 1, addressed: [String] = [], work: SlackTriageWork? = nil) -> SlackTriageItem {
            SlackTriageItem(id: id, kind: kind, summary: summary, who: who, channel: channel, channelKind: channelKind, at: ago(minutes),
                            permalink: link + id, messages: messages, addressed: addressed, work: work)
        }
        let start = Calendar.current.date(byAdding: .hour, value: -12, to: now).map { min($0, Calendar.current.startOfDay(for: now)) } ?? now
        return SlackSummary(
            state: "ready", windowStart: start.timeIntervalSince1970 * 1000, generatedAt: ago(4), refreshing: false, source: "model",
            items: [
                item("C1:1", "bug", "Lena Park", "#support", "Share links 404 on staging after this morning's deploy", 6, messages: 3),
                item("D1:1", "ask", "Maya Chen", "Maya Chen", "Can the share-link API ship before Friday's demo?", 18, channelKind: "dm", addressed: ["dm"]),
                item("C2:1", "feature", "Arjun Rao", "#product", "Export the weekly report as CSV", 52, addressed: ["name"]),
                item("C3:1", "bug", "Tom Baker", "#eng-release", "Android build fails on the new signing step", 140, addressed: ["mention"],
                     work: SlackTriageWork(workspaceId: "demo", requestId: "req_demo", at: ago(30), status: "in-progress",
                                           orchestratorId: nil, paneId: nil, sessionLabel: "Fix Android signing")),
            ],
            error: nil, team: "Demo Co")
    }

    static func windowLabel(start: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if start == calendar.startOfDay(for: now) { return "Since midnight" }
        var style = Date.FormatStyle(date: .omitted, time: .shortened, locale: calendar.locale ?? .current, calendar: calendar)
        style.timeZone = calendar.timeZone
        let time = start.formatted(style)
        if calendar.isDate(start, inSameDayAs: now) { return "Since \(time)" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(start, inSameDayAs: yesterday) {
            return "Since \(time) yesterday"
        }
        var full = Date.FormatStyle(date: .abbreviated, time: .shortened, locale: calendar.locale ?? .current, calendar: calendar)
        full.timeZone = calendar.timeZone
        return "Since \(start.formatted(full))"
    }
}

/// One actionable thing from Slack (several messages about the same thing are one item).
struct SlackTriageItem: Codable, Hashable, Sendable, Identifiable {
    /// Stable across refreshes: the oldest Slack message it covers.
    var id: String
    /// `bug`, `feature` or `ask`.
    var kind: String
    /// One plain line.
    var summary: String
    /// Who asked.
    var who: String
    /// `#general`, or the other person's name (DM), or the names (group DM).
    var channel: String
    /// `channel`, `dm`, `group-dm`.
    var channelKind: String
    var at: Double
    var permalink: String?
    /// How many Slack messages it covers.
    var messages: Int = 1
    /// Why it's addressed to you: `dm`, `mention`, `name`, `thread`.
    @DefaultEmpty var addressed: [String] = []
    /// Set after "Work on it".
    var work: SlackTriageWork?

    var url: URL? { permalink.flatMap(URL.init(string:)) }
    var isDM: Bool { channelKind != "channel" }

    /// The badge: "Bug", "Feature", "Ask".
    var kindLabel: String {
        switch kind {
        case "bug": "Bug"
        case "feature": "Feature"
        default: "Ask"
        }
    }

    var kindSymbol: String {
        switch kind {
        case "bug": "ladybug"
        case "feature": "sparkles"
        default: "questionmark.bubble"
        }
    }

    /// "Maya Chen" in a DM (the channel is them), else "Lena Park in #support".
    var whoAndWhere: String { channelKind == "dm" ? who : "\(who) in \(channel)" }

    /// A longer line for VoiceOver.
    var accessibilityText: String {
        var parts = ["\(kindLabel): \(summary)", "from \(whoAndWhere)"]
        if let work { parts.append(work.statusLabel) }
        return parts.joined(separator: ", ")
    }
}

/// "Work on it" was used: the ledger request it became and its live state.
struct SlackTriageWork: Codable, Hashable, Sendable {
    var workspaceId: String
    var requestId: String
    var at: Double
    /// `open`, `in-progress`, `review`, `done`, `cancelled`.
    var status: String
    /// The Session it went to, once the Workspace agent started one.
    var orchestratorId: String?
    var paneId: String?
    var sessionLabel: String?

    /// "Sent", "In progress", "In review", "Done", "Cancelled".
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

/// `POST /slack-summary/items/:id/work` and `/dismiss`: the list as it is now.
struct SlackItemResult: Decodable, Sendable {
    var ok: Bool
    var requestId: String?
    var summary: SlackSummary
}

/// `POST /slack-summary/items/:id/work` body.
struct SlackWorkRequest: Encodable, Sendable {
    var workspaceId: String
}
