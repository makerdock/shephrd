import Foundation

/// What a cloud Session's disconnected icon says (on hover and to VoiceOver) while its tab is not attached to its box (`CloudSessionInfo.link`). Foundation-only:
/// compiled into the iPhone app as well, so both say the same words. The chat then shows the last screen the server
/// kept from while it was attached (`GET /agents/:paneId/content` → `terminal`), read-only and never newer than `since`.
enum CloudLinkNotice {
    static func title(_ link: CloudLink) -> String {
        switch link.state {
        case "reconnecting": return "Disconnected from its cloud box · reconnecting"
        case "paused": return "Its cloud box is paused"
        case "deleted": return "Its cloud box was deleted"
        default: return "Disconnected from its cloud box"
        }
    }

    /// The icon's hover and VoiceOver text: the title and what is shown. The chat itself carries no such text.
    static func label(_ link: CloudLink, hasCache: Bool, now: Date = Date()) -> String {
        title(link) + ". " + subtitle(link, hasCache: hasCache, now: now)
    }

    /// The cached screen when it holds anything but blanks, else nil.
    static func kept(_ screen: String?) -> String? {
        guard let screen, !screen.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return screen
    }

    /// "Showing the last update from 12 min ago." when a screen was kept, else what is missing. `link.since` is when the
    /// tab lost the box, which is when the kept screen stopped changing.
    static func subtitle(_ link: CloudLink, hasCache: Bool, now: Date = Date()) -> String {
        guard hasCache else { return "Nothing was kept from before it disconnected, so there is nothing to show yet." }
        let age = link.since.map { " from " + Self.age(sinceMs: $0, now: now) } ?? ""
        return "Showing the last update\(age). Read-only."
    }

    /// "just now", "12 min ago", "3 h ago", "2 days ago"; a time in the future reads "just now".
    static func age(sinceMs: Double, now: Date) -> String {
        let s = max(0, now.timeIntervalSince1970 - sinceMs / 1000)
        switch s {
        case ..<60: return "just now"
        case ..<3600: return "\(Int(s / 60)) min ago"
        case ..<86_400: return "\(Int(s / 3600)) h ago"
        default: return "\(Int(s / 86_400)) day\(s >= 172_800 ? "s" : "") ago"
        }
    }

    /// The screen's last `lines` lines with blank trailing rows dropped: a pane read has a lot of them, and a huge
    /// screen is still only a window.
    static func tail(_ text: String, lines: Int) -> String {
        var rows = text.components(separatedBy: "\n")
        while let last = rows.last, last.trimmingCharacters(in: .whitespaces).isEmpty { rows.removeLast() }
        return rows.suffix(lines).joined(separator: "\n")
    }
}

/// The `fallbacks` of `GET /stats/transcripts` (`TranscriptStats` in packages/shared): chats read from a screen instead of a
/// transcript, by reason. `expected` are the by-design ones; `cloud-exec` is a cloud Session whose box transcript could not be read.
struct TranscriptFallbacks: Decodable, Hashable, Sendable {
    var total: Int
    var expected: Int
    var byReason: [String: Int]

    /// "This run: 3 reads of its box fell back to the screen (12 chat fallbacks in all, 4 by design)."; nil when none did.
    var cloudLine: String? {
        guard let n = byReason["cloud-exec"], n > 0 else { return nil }
        return "This run: \(n) read\(n == 1 ? "" : "s") of its box fell back to the screen (\(total) chat fallbacks in all, \(expected) by design)."
    }
}

/// What a cloud Session's chat says when it is empty or not fully live (`CloudSessionInfo.chat`, from the server's
/// `chatState`). Foundation-only like `CloudLinkNotice`, so the iPhone says the same words. Each empty state has its own:
/// the chat used to say "Waiting for its first message" for all of them.
enum CloudChatNotice {
    struct Words: Equatable {
        var title: String
        var subtitle: String
    }

    /// "12 s", "3 min", "1 h": how long until `ms` (epoch), at least 1 s; nil when it is not in the future.
    static func until(_ ms: Double?, now: Date) -> String? {
        guard let ms else { return nil }
        let s = Int((ms / 1000 - now.timeIntervalSince1970).rounded(.up))
        guard s > 0 else { return nil }
        if s < 90 { return "\(s) s" }
        if s < 5400 { return "\(Int((Double(s) / 60).rounded())) min" }
        return "\(Int((Double(s) / 3600).rounded())) h"
    }

    /// "attempt 3, next in 30 s", "attempt 3", "starting" (no attempt yet): the reattach progress.
    static func progress(_ link: CloudLink?, now: Date) -> String {
        guard let link, let n = link.attempt, n > 0 else { return "starting" }
        if let next = until(link.nextAt, now: now) { return "attempt \(n), next in \(next)" }
        return "attempt \(n)"
    }

    /// The title and line for an empty chat; nil when there is no reason (messages are showing, or an old server).
    static func empty(_ chat: CloudChatState?, link: CloudLink?, now: Date = Date()) -> Words? {
        guard let reason = chat?.reason else { return nil }
        switch reason {
        case "mirror-down":
            return Words(title: "Mirror disconnected, reattaching", subtitle: "Shephrd is reconnecting the tab to its box (\(progress(link, now: now))). The conversation shows up here as soon as the box answers.")
        case "reading-failed":
            let retry = until(chat?.nextReadAt, now: now).map { "Trying again in \($0)" } ?? "Trying again"
            return Words(title: "The box is not answering", subtitle: "\(retry)\(failures(chat)). Nothing was read from its conversation yet.")
        case "no-transcript":
            return Words(title: "No transcript yet", subtitle: "Its Claude session has not written anything on the box yet. Its conversation shows up here once it does.")
        case "box-paused":
            return Words(title: "Box paused", subtitle: "Its cloud box is paused, so nothing can be read. A message to the Session wakes it.")
        case "box-deleted":
            return Words(title: "Box deleted", subtitle: "Its cloud box is gone. What it did is on its pushed branch or PR.")
        case "idle-empty":
            return Words(title: "Idle, no messages", subtitle: "Its session exists but nothing has been said in it yet.")
        default:
            return nil
        }
    }

    /// One line over a chat that has messages while something is off, else nil.
    static func strip(_ chat: CloudChatState?, link: CloudLink?, now: Date = Date()) -> String? {
        switch chat?.reason {
        case "mirror-down":
            return "Mirror disconnected, reattaching (\(progress(link, now: now))). The conversation is still live from the box."
        case "reading-failed":
            let seen = chat?.readAt.map { " Showing what was read \(CloudLinkNotice.age(sinceMs: $0, now: now))." } ?? ""
            let retry = until(chat?.nextReadAt, now: now).map { " Trying again in \($0)." } ?? " Trying again."
            return "The box is not answering.\(seen)\(retry)"
        case "box-paused": return "Its cloud box is paused. A message to the Session wakes it."
        case "box-deleted": return "Its cloud box was deleted."
        default: return nil
        }
    }

    /// "Last screen 12 min ago" for the Show terminal fallback; nil when no screen was kept.
    static func screenAge(_ chat: CloudChatState?, now: Date = Date()) -> String? {
        guard let at = chat?.screenAt else { return nil }
        return "last screen " + CloudLinkNotice.age(sinceMs: at, now: now)
    }

    private static func failures(_ chat: CloudChatState?) -> String {
        guard let n = chat?.failures, n > 1 else { return "" }
        return " (\(n) tries failed)"
    }
}
