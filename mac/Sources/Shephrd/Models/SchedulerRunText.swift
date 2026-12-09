import Foundation

/// The words for a scheduler run log's rows, **shared with the iPhone app** (Foundation only; `mobile/project.yml`
/// compiles it). Pure, so `SchedulerRunTextTests` pins them.
enum SchedulerRunText {
    /// "Running" while it runs, then how it ended.
    static func status(_ s: SchedulerRunStatus) -> String {
        switch s {
        case .fired: return "Running"
        case .ok: return "OK"
        case .failed: return "Failed"
        case .cancelled: return "Cancelled"
        case .skipped: return "Skipped"
        case .unknown: return "Unknown"
        }
    }

    /// "420 ms", "1.2 s", "34 s", "2m 05s", "1h 03m"; "—" while it runs.
    static func duration(_ ms: Double?) -> String {
        guard let ms else { return "—" }
        let v = max(0, ms)
        if v < 1000 { return "\(Int(v.rounded())) ms" }
        if v < 10_000 { return String(format: "%.1f s", v / 1000) }
        let s = Int((v / 1000).rounded())
        if s < 60 { return "\(s) s" }
        if s < 3600 { return String(format: "%dm %02ds", s / 60, s % 60) }
        return String(format: "%dh %02dm", s / 3600, s % 3600 / 60)
    }

    /// "14:02" today, "Yesterday 14:02", "Mon 14:02" within a week, else "Mar 3 14:02".
    static func when(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        let f = DateFormatter()
        f.calendar = calendar
        f.timeZone = calendar.timeZone
        f.locale = Locale(identifier: "en_US_POSIX")
        let clock = { (d: Date) -> String in f.dateFormat = "HH:mm"; return f.string(from: d) }
        if calendar.isDate(date, inSameDayAs: now) { return clock(date) }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "Yesterday " + clock(date) }
        if now.timeIntervalSince(date) < 6 * 86400, date <= now { f.dateFormat = "EEE HH:mm"; return f.string(from: date) }
        f.dateFormat = "MMM d HH:mm"
        return f.string(from: date)
    }

    /// The row's one line: the result's first non-empty line, or what the status says when there is none.
    static func summary(_ run: SchedulerRun) -> String {
        let first = run.text?.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
        if let first { return first }
        switch run.status {
        case .fired: return "Running…"
        case .ok: return "Finished with no output"
        case .failed: return "Failed with no error text"
        case .cancelled: return "Cancelled before it finished"
        case .skipped: return "Skipped"
        case .unknown: return ""
        }
    }

    /// "last OK 14:02", "last failed Yesterday 09:00", "running now"; nil before the first run. For a row's muted second line.
    static func last(_ run: SchedulerRun?, now: Date = Date()) -> String? {
        guard let run else { return nil }
        if run.status == .fired { return "running now" }
        let word = run.status == .ok ? "OK" : status(run.status).lowercased()
        return "last \(word) \(when(run.startedDate, now: now))"
    }

    /// "On schedule" / "Run by hand": what started the run.
    static func trigger(_ t: SchedulerTrigger) -> String {
        switch t {
        case .schedule: return "On schedule"
        case .manual: return "Run by hand"
        case .unknown: return ""
        }
    }

    /// The note under a cut result.
    static let truncatedNote = "Cut at 4 KB"

    /// Runs the server keeps per item.
    static let keptRuns = 50
}
