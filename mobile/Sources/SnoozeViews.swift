import SwiftUI

/// Snoozing a Needs-you card on the phone, as on the Mac (docs/API.md "Snoozed cards"): the quick picks
/// (`SnoozePreset`, shared with the Mac) and "Custom…", from the card's clock button, its ⋯ menu, and a long press on
/// the card. The deck pages sideways and the page scrolls up and down, so a swipe on the card itself would fight both:
/// the long press is the gesture. A snoozed card leaves the deck at once and is listed under "Snoozed (n)".

/// The quick picks as menu buttons, plus "Custom…" (which `custom` opens as a sheet).
struct SnoozeMenuItems: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    @Binding var custom: Bool

    var body: some View {
        ForEach(SnoozePreset.allCases) { p in
            Button(p.label) { Task { await store.snooze(item, until: p.date()) } }
        }
        Button("Custom…", systemImage: "calendar") { custom = true }
    }
}

/// The card header's clock button: the Snooze menu.
struct SnoozeButton: View {
    let item: AttentionItem
    @Binding var custom: Bool

    var body: some View {
        Menu {
            Section("Snooze until") { SnoozeMenuItems(item: item, custom: $custom) }
        } label: {
            Image(systemName: "clock").font(Theme.font(14, .semibold)).foregroundStyle(Theme.text2)
                .frame(width: 32, height: 28).contentShape(Rectangle())
        }
        .accessibilityLabel("Snooze")
    }
}

/// "Custom…": a date and time, a minute to 30 days out (the server's limit).
struct SnoozeCustomSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: AttentionItem
    @State private var when = Date().addingTimeInterval(30 * 60)

    var body: some View {
        let now = Date()
        NavigationStack {
            Form {
                DatePicker("Snooze until", selection: $when, in: now.addingTimeInterval(60)...now.addingTimeInterval(30 * 86400))
                    .datePickerStyle(.graphical)
            }
            .navigationTitle("Snooze")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Snooze") {
                        let until = max(when, Date().addingTimeInterval(5))
                        dismiss()
                        Task { await store.snooze(item, until: until) }
                    }
                }
            }
        }
        .presentationDetents([.large])
    }
}

/// "Snoozed (n)" under the Needs-you deck: folded; each card with when it comes back and Unsnooze. Absent when nothing
/// is snoozed.
struct SnoozedSection: View {
    @Environment(MobileStore.self) private var store
    /// One project's snoozed cards, or every project's.
    var workspaceId: String? = nil
    var showsProject = false
    @State private var open = false

    var body: some View {
        let items = store.snoozedItems(workspaceId)
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "clock").font(Theme.text(.footnote, .semibold))
                        Text("Snoozed (\(items.count))").font(Theme.text(.subheadline, .medium)).contentTransition(.numericText())
                        Spacer()
                        // Aqua: one chevron that turns as the section opens (`Motion.standard`).
                        Image(systemName: "chevron.right").font(Theme.text(.caption, .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .foregroundStyle(Theme.text2)
                    .padding(.horizontal, 14).padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(Theme.line).frame(height: Theme.hairline)
                        SnoozedRow(item: item, showsProject: showsProject).motionTransition(Motion.item)
                    }
                }
            }
            .card(radius: Theme.Radius.card)
            // Rows come and go as cards change state on the server; the section itself fades in and out.
            .motion(value: items.map(\.id))
            .motionTransition(Motion.item)
        }
    }
}

struct SnoozedRow: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    var showsProject = false

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(AttentionCard.title(item, session: store.sessionName(item)))
                    .font(Theme.text(.subheadline)).foregroundStyle(Theme.text).lineLimit(2)
                Text(subtitle).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 6)
            Button("Unsnooze") { Task { await store.unsnooze(item) } }
                .font(Theme.text(.subheadline, .semibold)).tint(Theme.accent)
                .buttonStyle(.borderless)
                .fixedSize()
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var subtitle: String {
        let back = item.snooze.map { "Back \(SnoozePreset.label($0.until))" } ?? "Snoozed"
        guard showsProject, let ws = store.workspace(item.workspaceId) else { return back }
        return "\(ws.displayName) · \(back)"
    }
}
