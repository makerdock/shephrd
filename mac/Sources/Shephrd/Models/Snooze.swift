import Foundation

// Shared with the iPhone app (mobile/project.yml): Foundation only.

/// The quick picks on a card's Snooze menu: 1 hour, 3 hours, tomorrow 9am, next week (Monday 9am).
enum SnoozePreset: String, CaseIterable, Identifiable {
    case hour, threeHours, tomorrow, nextWeek

    var id: String { rawValue }

    var label: String {
        switch self {
        case .hour: return "1 hour"
        case .threeHours: return "3 hours"
        case .tomorrow: return "Tomorrow, 9 AM"
        case .nextWeek: return "Next week (Mon, 9 AM)"
        }
    }

    /// When it wakes, from `now` in `calendar`'s time zone.
    func date(from now: Date = Date(), calendar: Calendar = .current) -> Date {
        switch self {
        case .hour: return now.addingTimeInterval(3600)
        case .threeHours: return now.addingTimeInterval(3 * 3600)
        case .tomorrow:
            let tomorrow = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now)) ?? now
            return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        case .nextWeek:
            // The next Monday after today (a Monday's "next week" is a week away).
            let next = calendar.nextDate(after: calendar.startOfDay(for: now).addingTimeInterval(1), matching: DateComponents(weekday: 2), matchingPolicy: .nextTime) ?? now
            return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: next) ?? next
        }
    }

    /// "3:40 PM", "tomorrow 9:00 AM", "Mon 9:00 AM", "Dec 3, 9:00 AM": when a snooze ends.
    static func label(_ ms: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        let d = Date(timeIntervalSince1970: ms / 1000)
        let time = d.formatted(date: .omitted, time: .shortened)
        if calendar.isDate(d, inSameDayAs: now) { return time }
        if calendar.isDateInTomorrow(d) { return "tomorrow \(time)" }
        if d.timeIntervalSince(now) < 6 * 86400 { return "\(d.formatted(.dateTime.weekday(.abbreviated))) \(time)" }
        return d.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }
}
