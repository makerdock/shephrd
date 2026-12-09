import SwiftUI

/// The project's reminders and routines on the Todo page, as a folded group like "Closed": `Workspace.scheduled`,
/// live with every `state` event (nil on an older server, which reads as nothing). Read-only: snooze, cancel and
/// reschedule stay on the Mac (those routes aren't on the phone's allowlist); the next `state` refreshes the list. A row
/// opens its run log (`SchedulerLogsView`, `GET …/scheduler/:kind/:itemId/runs`, which is on the allowlist).
struct ScheduledSection: View {
    let workspace: Workspace
    @State private var open = false
    /// The "Fired" group (finished one-offs and routines, for their logs), folded.
    @State private var firedOpen = false

    var body: some View {
        let items = workspace.scheduled ?? ScheduledItems()
        let reminders = items.reminders
        let routines = items.routines
        let finished = items.finishedReminders.count + items.finishedRoutines.count
        VStack(spacing: 0) {
            Button {
                withAnimation(Motion.standard) { open.toggle() }
            } label: {
                HStack(spacing: 12) {
                    // Aqua: a section's glyph is muted ink; colour is for status.
                    Image(systemName: "clock").foregroundStyle(Theme.text2)
                    Text("Scheduled").font(Theme.text(.callout, .medium)).foregroundStyle(Theme.text)
                    Text("\(reminders.count + routines.count)").font(Theme.text(.callout)).foregroundStyle(Theme.text3)
                        .contentTransition(.numericText())
                    Spacer()
                    Image(systemName: "chevron.down").font(Theme.font(13, .semibold)).foregroundStyle(Theme.text3)
                        .rotationEffect(.degrees(open ? 180 : 0))
                }
                .padding(.horizontal, 16).frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                ForEach(reminders) { r in
                    Divider().overlay(Theme.line).padding(.leading, 44)
                    ScheduledReminderRow(reminder: r, session: sessionName(r.orchestratorId)).motionTransition(Motion.item)
                }
                ForEach(routines) { r in
                    Divider().overlay(Theme.line).padding(.leading, 44)
                    ScheduledRoutineRow(routine: r, session: sessionName(r.orchestratorId)).motionTransition(Motion.item)
                }
                if finished > 0 { firedGroup(items) }
            }
        }
        .card(radius: Theme.Radius.card)
        // A reminder fires or is snoozed on the Mac: its row leaves or moves.
        .motion(value: reminders.map(\.id) + routines.map(\.id))
        .motion(value: finished)
    }

    /// "Fired (N)": folded; each finished item opens its run log.
    @ViewBuilder private func firedGroup(_ items: ScheduledItems) -> some View {
        Divider().overlay(Theme.line)
        Button { withAnimation(Motion.standard) { firedOpen.toggle() } } label: {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle").font(Theme.text(.footnote, .semibold))
                Text("Fired (\(items.finishedReminders.count + items.finishedRoutines.count))").font(Theme.text(.subheadline, .medium))
                Spacer()
                Image(systemName: "chevron.right").font(Theme.text(.caption, .semibold))
                    .rotationEffect(.degrees(firedOpen ? 90 : 0))
            }
            .foregroundStyle(Theme.text2)
            .padding(.horizontal, 16).frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        if firedOpen {
            ForEach(items.finishedReminders) { r in
                Divider().overlay(Theme.line).padding(.leading, 44)
                FinishedRow(icon: "bell", title: r.title, run: r.lastRun) {
                    SchedulerLogsView(workspaceId: r.workspaceId, kind: .reminder, itemId: r.id, title: r.title, detail: "Fired once")
                }
            }
            ForEach(items.finishedRoutines) { r in
                Divider().overlay(Theme.line).padding(.leading, 44)
                FinishedRow(icon: "checklist", title: r.title, run: r.lastRun) {
                    SchedulerLogsView(workspaceId: r.workspaceId, kind: .routine, itemId: r.id, title: r.title, detail: r.status == .expired ? "Expired" : "Settled")
                }
            }
        }
    }

    /// The row's trailing "· <Session>" — the Session the reminder or routine watches, by orchestrator id.
    private func sessionName(_ orchestratorId: String?) -> String? {
        orchestratorId.flatMap { id in workspace.orchestrators.first { $0.id == id }?.displayName }
    }
}

/// A finished item in "Fired": icon, title, "last OK 14:02", a chevron; it pushes its run log.
private struct FinishedRow<Destination: View>: View {
    let icon: String
    let title: String
    let run: SchedulerRun?
    @ViewBuilder let destination: () -> Destination

    var body: some View {
        NavigationLink(destination: destination) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon).font(Theme.font(12)).foregroundStyle(Theme.text3).frame(width: 14).padding(.top, 3)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(Theme.text(.subheadline, .medium)).foregroundStyle(Theme.text2).lineLimit(2)
                    Text(SchedulerRunText.last(run) ?? "no run recorded").font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
                }
                Spacer(minLength: 6)
                Image(systemName: "chevron.right").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.text3).padding(.top, 3)
            }
            .padding(.horizontal, 16).padding(.vertical, 9)
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
        }
        .buttonStyle(.plain)
    }
}

/// One reminder: icon, title (plus the health check's last result), "every 2h · <Session>", and the next run on the
/// right ("Paused" for the paused built-in). Tap it for its run log.
private struct ScheduledReminderRow: View {
    let reminder: Reminder
    let session: String?

    var body: some View {
        NavigationLink {
            SchedulerLogsView(workspaceId: reminder.workspaceId, kind: .reminder, itemId: reminder.id, title: reminder.title,
                              detail: PhoneScheduleText.words(reminder) ?? "Once")
        } label: { row }
            .buttonStyle(.plain)
    }

    private var row: some View {
        let paused = !reminder.enabled
        return HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).font(Theme.font(12)).foregroundStyle(paused ? Theme.text3 : Theme.working)
                .frame(width: 14).padding(.top, 3)
            VStack(alignment: .leading, spacing: 2) {
                Text(reminder.title).font(Theme.text(.subheadline, .medium)).foregroundStyle(paused ? Theme.text2 : Theme.text).lineLimit(2)
                if reminder.isHealthCheck, let last = reminder.lastResult, !last.isEmpty {
                    Text(last).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
                }
                Text(subtitle).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 6)
            Text(paused ? "Paused" : PhoneScheduleText.next(reminder.nextAt))
                .font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            Image(systemName: "chevron.right").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.text3).padding(.top, 3)
        }
        .padding(.horizontal, 16).padding(.vertical, 9)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var icon: String {
        if reminder.isHealthCheck { return "waveform.path.ecg" }
        return reminder.isRecurring ? "repeat" : "bell"
    }

    /// "every 2h · Coinbase schema fix" (as on the Mac); empty when there's no schedule words and no Session.
    private var subtitle: String {
        var parts: [String] = []
        if let words = PhoneScheduleText.words(reminder) { parts.append(words) }
        if let last = SchedulerRunText.last(reminder.lastRun) { parts.append(last) }
        if let session { parts.append(session) }
        return parts.joined(separator: " · ")
    }
}

/// One routine: a checklist icon, its title, "checks every 10m · <last answer> · <Session>", next run on the right. Tap it for its run log.
private struct ScheduledRoutineRow: View {
    let routine: Routine
    let session: String?

    var body: some View {
        NavigationLink {
            SchedulerLogsView(workspaceId: routine.workspaceId, kind: .routine, itemId: routine.id, title: routine.title,
                              detail: "Checks every \(PhoneScheduleText.interval(routine.everyMs))")
        } label: { row }
            .buttonStyle(.plain)
    }

    private var row: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "checklist").font(Theme.font(12)).foregroundStyle(Theme.working)
                .frame(width: 14).padding(.top, 3)
            VStack(alignment: .leading, spacing: 2) {
                Text(routine.title).font(Theme.text(.subheadline, .medium)).foregroundStyle(Theme.text).lineLimit(2)
                Text(subtitle).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 6)
            Text(PhoneScheduleText.next(routine.nextAt)).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            Image(systemName: "chevron.right").font(Theme.text(.caption2, .semibold)).foregroundStyle(Theme.text3).padding(.top, 3)
        }
        .padding(.horizontal, 16).padding(.vertical, 9)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var subtitle: String {
        var parts = ["checks every \(PhoneScheduleText.interval(routine.everyMs))"]
        if let last = SchedulerRunText.last(routine.lastRun) { parts.append(last) }
        else if let why = routine.last?.why, !why.isEmpty { parts.append(why) }
        if let session { parts.append(session) }
        return parts.joined(separator: " · ")
    }
}

/// The Scheduled rows' words, ported from the Mac's `ScheduleText` (ScheduledList.swift; `phone`-prefixed so it can
/// never collide if that file is compiled in later). Nothing here computes a fire time: the next run is always the
/// server's `nextAt`.
enum PhoneScheduleText {
    /// "now", "in 45m", "in 2h", "in 3h 20m", "Tue 10:00", "Mar 3 10:00"; "—" with no next run.
    static func next(_ ms: Double?, now: Date = Date()) -> String {
        guard let ms else { return "—" }
        let date = Date(timeIntervalSince1970: ms / 1000)
        let s = date.timeIntervalSince(now)
        if s < 60 { return "now" }
        if s < 3600 { return "in \(Int(s / 60))m" }
        if s < 6 * 3600 {
            let m = Int(s) % 3600 / 60
            return "in \(Int(s / 3600))h" + (m >= 5 ? " \(m)m" : "")
        }
        let f = DateFormatter()
        let cal = Calendar.current
        if cal.isDateInToday(date) { f.dateFormat = "HH:mm" }
        else if cal.isDateInTomorrow(date) { return "tomorrow " + clock(date) }
        else if s < 6 * 86400 { f.dateFormat = "EEE HH:mm" }
        else { f.dateFormat = "MMM d HH:mm" }
        return f.string(from: date)
    }

    private static func clock(_ d: Date) -> String {
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        return f.string(from: d)
    }

    /// "30m", "2h", "1d", "90m".
    static func interval(_ ms: Double) -> String {
        let m = Int((ms / 60_000).rounded())
        if m >= 1440, m % 1440 == 0 { return "\(m / 1440)d" }
        if m >= 60, m % 60 == 0 { return "\(m / 60)h" }
        return "\(max(1, m))m"
    }

    /// The schedule in words: "every 2h", "weekdays 10:00", "daily 09:30", or the `when` as written. nil for a one-off
    /// (its next run already says when).
    static func words(_ r: Reminder) -> String? {
        switch r.schedule {
        case .once: return nil
        case .every(let ms): return ms > 0 ? "every \(interval(ms))" : r.when
        case .cron(let expr): return cron(expr) ?? r.when
        case .unknown: return r.when.isEmpty ? nil : r.when
        }
    }

    /// The common cron shapes ("M H * * D") in words; nil for anything else.
    static func cron(_ expr: String) -> String? {
        let f = expr.split(separator: " ").map(String.init)
        guard f.count == 5, let m = Int(f[0]), let h = Int(f[1]), (0..<60).contains(m), (0..<24).contains(h),
              f[2] == "*", f[3] == "*" else { return nil }
        let time = String(format: "%02d:%02d", h, m)
        let days = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"]
        switch f[4] {
        case "*": return "daily \(time)"
        case "1-5": return "weekdays \(time)"
        case "0,6", "6,0": return "weekends \(time)"
        default:
            if let d = Int(f[4]), (0...7).contains(d) { return "\(days[d]) \(time)" }
            return nil
        }
    }
}
