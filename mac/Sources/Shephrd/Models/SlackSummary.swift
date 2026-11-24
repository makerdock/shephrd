import Foundation

// The Overview's Slack summary: the Codable mirror of `SlackSummary` in packages/shared (`slack.ts`), from
// `GET /api/slack-summary`, `POST /api/slack-summary/refresh` and the SSE `slack-summary` event. Foundation only:
// the iPhone app compiles this file as-is (mobile/project.yml).

/// What happened in your Slack since the window's start, grouped by conversation, newest first.
struct SlackSummary: Codable, Hashable, Sendable {
    /// `ready`, `no-composio` (no Composio key), `not-connected` (Slack isn't connected), `error`.
    var state: String
    /// The earlier of local midnight today and 12 hours ago (ms epoch).
    var windowStart: Double
    /// When it was read from Slack (ms epoch), nil before the first read.
    var generatedAt: Double?
    /// A refresh is running; a `slack-summary` event follows.
    var refreshing: Bool = false
    /// `model` or `facts` (the messages' own lines: the summary model didn't answer).
    var source: String?
    /// Newest activity first.
    @DefaultEmpty var groups: [SlackSummaryGroup] = []
    var error: String?
    var team: String?

    var isReady: Bool { state == "ready" }
    var needsComposio: Bool { state == "no-composio" }
    var needsSlack: Bool { state == "not-connected" }
    var isError: Bool { state == "error" }

    /// "Since midnight", "Since 9:00 PM yesterday": the window as the card's subtitle.
    func windowLabel(now: Date = Date(), calendar: Calendar = .current) -> String {
        SlackSummary.windowLabel(start: Date(timeIntervalSince1970: windowStart / 1000), now: now, calendar: calendar)
    }

    /// A made-up summary (no real Slack content) for screenshots: the Mac's `--render-overview` and the phone's
    /// `-slackFixture`: a DM, a mention, a thread and a busy channel, newest first.
    static func demo(now: Date = Date()) -> SlackSummary {
        let nowMs = now.timeIntervalSince1970 * 1000
        func ago(_ minutes: Double) -> Double { nowMs - minutes * 60_000 }
        let link = "https://demo.slack.com/archives/"
        func item(_ id: String, _ who: String, _ gist: String, _ minutes: Double, mention: Bool = false) -> SlackSummaryItem {
            SlackSummaryItem(id: id, who: who, gist: gist, at: ago(minutes), permalink: link + id, mention: mention)
        }
        let start = Calendar.current.date(byAdding: .hour, value: -12, to: now).map { min($0, Calendar.current.startOfDay(for: now)) } ?? now
        return SlackSummary(
            state: "ready", windowStart: start.timeIntervalSince1970 * 1000, generatedAt: ago(4), refreshing: false, source: "model",
            groups: [
                SlackSummaryGroup(id: "D1", channel: "Maya Chen", kind: "dm", reasons: ["dm"], lastActivityAt: ago(6), messages: 5,
                                  items: [item("D1/p1", "Maya Chen", "Asks if the share-link API can ship before Friday's demo", 6),
                                          item("D1/p2", "Maya Chen", "Sent the updated pricing deck for review", 52)]),
                SlackSummaryGroup(id: "C1", channel: "#eng-release", kind: "channel", reasons: ["mention", "thread"], lastActivityAt: ago(18), messages: 14,
                                  items: [item("C1/p1", "Arjun Rao", "Needs your sign-off on the 2.4 release notes", 18, mention: true),
                                          item("C1/p2", "Lena Park", "Staging deploy is green; prod rollout starts at 3 PM", 75),
                                          item("C1/p3", "Arjun Rao", "Two flaky e2e tests muted until Monday", 140)]),
                SlackSummaryGroup(id: "G1", channel: "Sam, Priya", kind: "group-dm", reasons: ["dm"], lastActivityAt: ago(95), messages: 3,
                                  items: [item("G1/p1", "Priya Nair", "Offsite moved to the 12th; venue confirmed", 95)]),
                SlackSummaryGroup(id: "C2", channel: "#design", kind: "channel", reasons: ["active"], lastActivityAt: ago(210), messages: 9,
                                  items: [item("C2/p1", "Tom Baker", "New onboarding screens are up for feedback", 210),
                                          item("C2/p2", "Ines Duarte", "Icon set v3 replaces the old glyphs next sprint", 300)]),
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

/// One conversation: a channel, a DM or a group DM, with its lines newest first.
struct SlackSummaryGroup: Codable, Hashable, Sendable, Identifiable {
    var id: String
    /// `#general`, or the other person's name (DM), or the names (group DM).
    var channel: String
    /// `channel`, `dm`, `group-dm`.
    var kind: String
    /// Why it's here: `dm`, `mention`, `thread`, `active`.
    @DefaultEmpty var reasons: [String] = []
    var lastActivityAt: Double
    var messages: Int = 0
    @DefaultEmpty var items: [SlackSummaryItem] = []

    var mentionsYou: Bool { reasons.contains("mention") }
    var symbol: String {
        switch kind {
        case "dm": "person"
        case "group-dm": "person.2"
        default: "number"
        }
    }
}

/// One line: who, a one-line gist, when, and Slack's permalink.
struct SlackSummaryItem: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var who: String
    var gist: String
    var at: Double
    var permalink: String?
    var mention: Bool = false

    var url: URL? { permalink.flatMap(URL.init(string:)) }
}
