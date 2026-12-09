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
