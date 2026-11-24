import Foundation

/// Times in a chat transcript, one style for every row that shows one (your bubble's footer, a folded report or
/// reminder): small and muted, as the Mac's footer ("You · 2m ago · Seen"), and as a clock time so it never goes stale
/// on a screen left open. Older than today it carries the day ("Yesterday 9:41 AM", "Mon 9:41 AM", "Nov 2, 9:41 AM").
enum ChatTime {
    /// Two of your messages this close together are one group: only the last one shows its time (iMessage's rule).
    static let groupGap: Double = 5 * 60 * 1000

    static func label(_ ms: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        let time = date.formatted(date: .omitted, time: .shortened)
        if calendar.isDate(date, inSameDayAs: now) { return time }
        if calendar.isDateInYesterday(date) { return "Yesterday \(time)" }
        if let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day, days < 7 {
            return "\(date.formatted(.dateTime.weekday(.abbreviated))) \(time)"
        }
        return "\(date.formatted(.dateTime.month(.abbreviated).day())), \(time)"
    }

    /// The ids of your messages that end a group, so show a time: the next row is not yours, is a folded notice, or
    /// came more than `groupGap` later. A message with an ack always shows its footer ("Seen", the error).
    static func timed(_ messages: [ChatMessage], isNotice: (ChatMessage) -> Bool) -> Set<String> {
        var out = Set<String>()
        for (i, m) in messages.enumerated() where m.role == .user && !isNotice(m) {
            guard m.ack == nil, i + 1 < messages.count else { out.insert(m.id); continue }
            let next = messages[i + 1]
            if next.role != .user || isNotice(next) || next.ts - m.ts > groupGap { out.insert(m.id) }
        }
        return out
    }
}
