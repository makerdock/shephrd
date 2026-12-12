import SwiftUI

/// "Automations · Wakes the Workspace agent", collapsible: the Workspace's active reminders (the built-in Session health
/// check included, paused or not) and routines, from `workspace.scheduled` (live with every `state` event; nil on an
/// older server reads as empty). Hover a row for its actions: Snooze / Cancel, or for the health check Pause/Resume
/// and its interval. The server's next `state` event refreshes the list after an action.
struct ScheduledList: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace
    /// Inside the side drawer (`DrawerSection`): the section header above says "Automations" and counts, so none here, and
    /// a long list shows its first `Self.shownCount` rows until "Show all".
    var embedded = false
    /// Opens a row's run log (the drawer swaps its content for `SchedulerLogsPanel`); nil hides the Logs affordance.
    var openLogs: ((SchedulerLogTarget) -> Void)? = nil
    static let shownCount = 6
    @State private var showAll = false
    /// The "Fired" group at the bottom (finished one-offs and routines, for their logs) is folded until opened.
    @State private var firedOpen = false
    @AppStorage("scheduledCollapsed") private var collapsed = false
    /// `--render-workspace` always draws it open.
    @Environment(\.renderingSnapshot) private var snapshot
    /// Rows just cancelled, hidden until the next `state` drops them (undone if the call fails).
    @State private var hidden: Set<String> = []

    var body: some View {
        let items = store.scheduled(workspace)
        let reminders = items.reminders.filter { !hidden.contains($0.id) }
        let routines = items.routines.filter { !hidden.contains($0.id) }
        if embedded {
            embeddedBody(reminders: reminders, routines: routines)
        } else {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(Motion.standard) { collapsed.toggle() } } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: collapsed && !snapshot ? "chevron.right" : "chevron.down").font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.textFaint).frame(width: 10)
                    Text("Automations").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(reminders.count + routines.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                    Spacer()
                    Text("Wakes the Workspace agent").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.bottom, 12)
            if snapshot || !collapsed {
                Rectangle().fill(Theme.line).frame(height: 1)
                ForEach(reminders) { r in
                    ScheduledReminderRow(reminder: r, openLogs: openLogs, hide: { hidden.insert(r.id) }, unhide: { hidden.remove(r.id) })
                    Rectangle().fill(Theme.line).frame(height: 1)
                }
                ForEach(routines) { r in
                    ScheduledRoutineRow(routine: r, openLogs: openLogs, hide: { hidden.insert(r.id) }, unhide: { hidden.remove(r.id) })
                    Rectangle().fill(Theme.line).frame(height: 1)
                }
                if reminders.isEmpty && routines.isEmpty {
                    Text("No automations").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 16)
                }
            }
        }
        }
    }

    /// Reminders then routines in one list, capped at `shownCount` until "Show all N".
    private func embeddedBody(reminders: [Reminder], routines: [Routine]) -> some View {
        let total = reminders.count + routines.count
        let capped = !showAll && total > Self.shownCount
        let shownReminders = capped ? Array(reminders.prefix(Self.shownCount)) : reminders
        let shownRoutines = capped ? Array(routines.prefix(max(0, Self.shownCount - shownReminders.count))) : routines
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(shownReminders) { r in
                ScheduledReminderRow(reminder: r, openLogs: openLogs, hide: { hidden.insert(r.id) }, unhide: { hidden.remove(r.id) })
                if r.id != shownReminders.last?.id || !shownRoutines.isEmpty { Rectangle().fill(Theme.line).frame(height: 1) }
            }
            ForEach(shownRoutines) { r in
                ScheduledRoutineRow(routine: r, openLogs: openLogs, hide: { hidden.insert(r.id) }, unhide: { hidden.remove(r.id) })
                if r.id != shownRoutines.last?.id { Rectangle().fill(Theme.line).frame(height: 1) }
            }
            if total == 0 && finishedCount == 0 {
                Text("No automations yet. Ask the Workspace agent to remind you of something.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true).padding(.vertical, 14)
            } else if total > Self.shownCount {
                Rectangle().fill(Theme.line).frame(height: 1)
                Button { withAnimation(DrawerMotion.content) { showAll.toggle() } } label: {
                    Text(capped ? "Show all \(total)" : "Show fewer").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            firedGroup
        }
    }

    private var finishedCount: Int {
        let items = store.scheduled(workspace)
        return items.finishedReminders.count + items.finishedRoutines.count
    }

    /// "Fired (N)": folded; finished one-off reminders and settled or expired routines, each opening its run log.
    @ViewBuilder private var firedGroup: some View {
        let items = store.scheduled(workspace)
        if finishedCount > 0, openLogs != nil {
            Rectangle().fill(Theme.line).frame(height: 1)
            Button { withAnimation(DrawerMotion.content) { firedOpen.toggle() } } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
                        .rotationEffect(.degrees(firedOpen || snapshot ? 90 : 0)).frame(width: 10)
                    Text("Fired").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text)
                    Text("\(finishedCount)").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).monospacedDigit()
                    Spacer()
                }
                .padding(.vertical, 10).padding(.horizontal, ScheduledRowStyle.inset).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(firedOpen ? "expanded" : "collapsed")
            if firedOpen || snapshot {
                ForEach(items.finishedReminders) { r in
                    FinishedRow(icon: r.isRecurring ? "repeat" : "bell", title: r.title, run: r.lastRun, at: r.lastAt) {
                        openLogs?(SchedulerLogTarget(kind: .reminder, itemId: r.id, workspaceId: r.workspaceId, title: r.title, detail: "Fired once"))
                    }
                }
                ForEach(items.finishedRoutines) { r in
                    FinishedRow(icon: "checklist", title: r.title, run: r.lastRun, at: r.last?.at) {
                        openLogs?(SchedulerLogTarget(kind: .routine, itemId: r.id, workspaceId: r.workspaceId, title: r.title,
                                                     detail: r.status == .expired ? "Expired" : "Settled"))
                    }
                }
            }
        }
    }
}

/// A finished item in the "Fired" group: icon, title, "last OK 14:02"; a click opens its log.
private struct FinishedRow: View {
    var icon: String
    var title: String
    var run: SchedulerRun?
    var at: Double?
    var open: () -> Void

    var body: some View {
        Button(action: open) {
            HoverWrap { hovering in
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: icon).font(.system(size: 11)).foregroundStyle(Theme.iconFaint).frame(width: 12).padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                        Text(SchedulerRunText.last(run) ?? "no run recorded").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    Image(systemName: "list.bullet.rectangle").font(.system(size: 11)).foregroundStyle(hovering ? Theme.text : Theme.iconFaint)
                }
                .scheduledRowChrome(hovering: hovering)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Logs for \(title)")
    }
}

/// One reminder: icon, title (plus the health check's last result), "in 45m · every 2h · <Session>", and the next
/// run on the right, which hover swaps for the actions.
private struct ScheduledReminderRow: View {
    @Environment(AppStore.self) private var store
    var reminder: Reminder
    var openLogs: ((SchedulerLogTarget) -> Void)?
    var hide: () -> Void
    var unhide: () -> Void

    var body: some View {
        let r = reminder
        let paused = !r.enabled
        HoverWrap { hovering in
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: icon).font(.system(size: 11)).foregroundStyle(paused ? Theme.iconFaint : Theme.icon)
                    .frame(width: 12).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(r.title).font(Theme.font(13.5, .medium)).foregroundStyle(paused ? Theme.text : Theme.textStrong).lineLimit(1)
                    if r.isHealthCheck, let last = r.lastResult, !last.isEmpty {
                        Text(last).font(Theme.font(12.5)).foregroundStyle(paused ? Theme.textFaint : Theme.text).lineLimit(1)
                    }
                    ScheduledSubtitle(parts: subtitle, orchestratorId: r.orchestratorId)
                }
                Spacer(minLength: 6)
                if hovering {
                    actions
                } else {
                    Text(paused ? "Paused" : ScheduleText.next(r.nextAt))
                        .font(Theme.font(12.5)).foregroundStyle(paused ? Theme.textFaint : Theme.text).lineLimit(1)
                }
            }
            .scheduledRowChrome(hovering: hovering)
            .onTapGesture { openLogs?(logTarget) }
        }
        .help(r.task)
    }

    private var logTarget: SchedulerLogTarget {
        SchedulerLogTarget(kind: .reminder, itemId: reminder.id, workspaceId: reminder.workspaceId, title: reminder.title,
                           detail: ScheduleText.words(reminder) ?? "Once")
    }

    private var icon: String {
        if reminder.isHealthCheck { return "waveform.path.ecg" }
        return reminder.isRecurring ? "repeat" : "bell"
    }

    private var subtitle: [String] {
        (ScheduleText.words(reminder).map { [$0] } ?? []) + (SchedulerRunText.last(reminder.lastRun).map { [$0] } ?? [])
    }

    @ViewBuilder private var actions: some View {
        let r = reminder
        HStack(spacing: 2) {
            if let openLogs {
                Button { openLogs(logTarget) } label: { ScheduledIcon(name: "list.bullet.rectangle") }
                    .buttonStyle(.plain)
                    .help("Logs")
                    .accessibilityLabel("Logs for \(r.title)")
            }
            if r.enabled {
                Menu {
                    ForEach(ScheduleText.snoozes, id: \.value) { s in
                        Button(s.label) { store.snooze(r, for: s.value, label: s.phrase) }
                    }
                } label: { ScheduledIcon(name: "moon.zzz") }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .help("Snooze")
            }
            if r.isHealthCheck {
                Menu {
                    ForEach(ScheduleText.healthIntervals, id: \.self) { when in
                        Button { store.reschedule(r, when: when) } label: {
                            if ScheduleText.same(r, when) { Label(when.capitalizedFirst, systemImage: "checkmark") } else { Text(when.capitalizedFirst) }
                        }
                    }
                } label: { ScheduledIcon(name: "timer") }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .help("How often it runs")
                Button { store.setEnabled(r, !r.enabled) } label: { ScheduledIcon(name: r.enabled ? "pause" : "play") }
                    .buttonStyle(.plain)
                    .help(r.enabled ? "Pause the health check" : "Resume the health check")
            } else {
                Button {
                    withAnimation(Motion.standard) { hide() }
                    store.cancel(r, onError: unhide)
                } label: { ScheduledIcon(name: "xmark") }
                    .buttonStyle(.plain)
                    .help("Cancel")
            }
        }
    }
}

/// One routine: a checklist icon, its title, "checks every 10m · <last answer> · <Session>", and Cancel on hover.
private struct ScheduledRoutineRow: View {
    var routine: Routine
    var openLogs: ((SchedulerLogTarget) -> Void)?
    var hide: () -> Void
    var unhide: () -> Void
    @Environment(AppStore.self) private var store

    var body: some View {
        let r = routine
        HoverWrap { hovering in
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "checklist").font(.system(size: 11)).foregroundStyle(Theme.icon).frame(width: 12).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(r.title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    ScheduledSubtitle(parts: subtitle, orchestratorId: r.orchestratorId)
                }
                Spacer(minLength: 6)
                if hovering {
                    HStack(spacing: 2) {
                        if let openLogs {
                            Button { openLogs(logTarget) } label: { ScheduledIcon(name: "list.bullet.rectangle") }
                                .buttonStyle(.plain)
                                .help("Logs")
                                .accessibilityLabel("Logs for \(r.title)")
                        }
                        Button {
                            withAnimation(Motion.standard) { hide() }
                            store.cancel(r, onError: unhide)
                        } label: { ScheduledIcon(name: "xmark") }
                            .buttonStyle(.plain)
                            .help("Cancel")
                    }
                } else {
                    Text(ScheduleText.next(r.nextAt)).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
            }
            .scheduledRowChrome(hovering: hovering)
            .onTapGesture { openLogs?(logTarget) }
        }
        .help(helpText)
    }

    private var logTarget: SchedulerLogTarget {
        SchedulerLogTarget(kind: .routine, itemId: routine.id, workspaceId: routine.workspaceId, title: routine.title,
                           detail: "Checks every \(ScheduleText.interval(routine.everyMs))")
    }

    private var subtitle: [String] {
        var parts = ["checks every \(ScheduleText.interval(routine.everyMs))"]
        if let last = SchedulerRunText.last(routine.lastRun) { parts.append(last) }
        else if let why = routine.last?.why, !why.isEmpty { parts.append(why) }
        return parts
    }

    private var helpText: String {
        switch routine.check {
        case .prMerged(let url): return "Fires once \(url) merges"
        case .question(let q): return q
        case .unknown: return routine.title
        }
    }
}

/// "every 2h · Coinbase schema fix": the muted second line, with the target Session as a link to its tab.
private struct ScheduledSubtitle: View {
    @Environment(AppStore.self) private var store
    var parts: [String]
    var orchestratorId: String?

    var body: some View {
        let target = orchestratorId.flatMap { store.orchestrator($0) }
        if !parts.isEmpty || target != nil {
            HStack(spacing: 0) {
                Text(parts.joined(separator: " · ")).lineLimit(1)
                if let o = target {
                    if !parts.isEmpty { Text(" · ") }
                    Button { store.jump(to: o.id) } label: {
                        Text(store.plan(for: o)?.title ?? o.displayName).foregroundStyle(Theme.text).lineLimit(1)
                    }
                    .buttonStyle(.plain)
                    .help("Open its tab")
                }
            }
            .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
        }
    }
}

/// The padding and hover card both rows share. The content sits `inset` in from the card on each side, so the icons
/// aren't flush against the card's or the dividers' left edge, and the right-hand time or actions keep the same inset.
enum ScheduledRowStyle {
    static let inset: CGFloat = 12
}

extension View {
    func scheduledRowChrome(hovering: Bool) -> some View {
        padding(.vertical, 10)
            .padding(.horizontal, ScheduledRowStyle.inset)
            .contentShape(Rectangle())
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hovering ? Theme.ink1 : .clear))
            // Hover swaps the next-run time for the row's actions: a quick fade, not a jump.
            .motion(Motion.quick, value: hovering)
    }
}

private struct ScheduledIcon: View {
    var name: String
    var body: some View {
        Image(systemName: name).font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.text)
            .frame(width: 22, height: 22).contentShape(Rectangle())
    }
}

/// Words for the Automations rows. Nothing here computes a fire time: the next run is always the server's `nextAt`.
enum ScheduleText {
    struct Snooze { var label: String; var value: String; var phrase: String }
    /// The Snooze menu; `value` is the `for` the server reads.
    static let snoozes = [Snooze(label: "1 hour", value: "1h", phrase: "for 1 hour"),
                          Snooze(label: "3 hours", value: "3h", phrase: "for 3 hours"),
                          Snooze(label: "Tomorrow 9am", value: "tomorrow 9am", phrase: "to tomorrow 9am"),
                          Snooze(label: "3 days", value: "3d", phrase: "for 3 days")]
    /// The health check's interval menu (`PATCH {when}`).
    static let healthIntervals = ["every 1h", "every 2h", "every 4h", "every 8h"]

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

    /// Whether the reminder already runs at this interval ("every 4h").
    static func same(_ r: Reminder, _ when: String) -> Bool {
        if r.when.lowercased() == when { return true }
        guard case .every(let ms) = r.schedule else { return false }
        return "every \(interval(ms))" == when
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
