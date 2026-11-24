import SwiftUI

/// The Snooze control in a Needs-you card's header: a small clock icon that opens the quick picks (`SnoozePreset`:
/// 1 hour, 3 hours, tomorrow 9 AM, next Monday 9 AM) and "Custom…", which opens a date picker. Snoozing hides the card
/// until then, or until the thing behind it changes (`AppStore.snooze`, SnoozeStore.swift).
struct SnoozeMenu: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    @State private var custom = false
    @State private var when = Date().addingTimeInterval(30 * 60)

    var body: some View {
        if snapshot {
            icon
        } else {
            Menu {
                Section("Snooze until") {
                    ForEach(SnoozePreset.allCases) { p in
                        Button(p.label) { store.snooze(item, until: p.date()) }
                    }
                }
                Divider()
                Button("Custom…") {
                    when = Date().addingTimeInterval(30 * 60)
                    custom = true
                }
            } label: { icon }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Snooze")
            .popover(isPresented: $custom, arrowEdge: .bottom) {
                SnoozeCustomPicker(when: $when) { date in
                    custom = false
                    store.snooze(item, until: date)
                } cancel: { custom = false }
            }
        }
    }

    private var icon: some View {
        Image(systemName: "clock").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text)
            .frame(width: 22, height: 22).contentShape(Rectangle())
    }
}

/// "Custom…": a date and time, at least a minute and at most 30 days out (the server's limit).
struct SnoozeCustomPicker: View {
    @Binding var when: Date
    var snooze: (Date) -> Void
    var cancel: () -> Void

    var body: some View {
        let now = Date()
        VStack(alignment: .leading, spacing: 10) {
            Text("Snooze until").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            DatePicker("", selection: $when, in: now.addingTimeInterval(60)...now.addingTimeInterval(30 * 86400), displayedComponents: [.date, .hourAndMinute])
                .labelsHidden()
                .datePickerStyle(.field)
            HStack {
                Spacer()
                Button("Cancel", action: cancel).keyboardShortcut(.cancelAction)
                Button("Snooze") { snooze(max(when, Date().addingTimeInterval(5))) }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(14)
        .frame(width: 260)
    }
}

/// "Snoozed (n)" at the bottom of Needs you: collapsed by default; each snoozed card with when it comes back and
/// Unsnooze. Absent when nothing is snoozed.
struct SnoozedRow: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    @State var open = false

    var body: some View {
        let items = store.snoozedItems(workspaceId)
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(.easeOut(duration: 0.15)) { open.toggle() } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "clock").font(.system(size: 10.5, weight: .semibold))
                        Text("Snoozed (\(items.count))").font(Theme.font(12.5, .medium))
                        Spacer()
                        Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 9.5, weight: .semibold))
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(Theme.lineFaint).frame(height: 1)
                        SnoozedItemRow(item: item)
                    }
                }
            }
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.ink1))
        }
    }
}

struct SnoozedItemRow: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).lineLimit(2)
                if let s = item.snooze {
                    Text("Back \(SnoozePreset.label(s.until)) or when it changes").font(Theme.font(11)).foregroundStyle(Theme.textFaint).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            Button("Unsnooze") { store.unsnooze(item) }
                .buttonStyle(.plain)
                .font(Theme.font(11.5, .medium))
                .foregroundStyle(Theme.accent)
                .fixedSize()
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
    }

    /// A blocked card's question without "<tab>: ", like the card's own title.
    private var title: String {
        item.kind == .blocked ? store.question(of: item) : item.title
    }
}
