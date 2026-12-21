import SwiftUI

/// The Overview's banner when the Mac is overloaded or every agent is paused (the load guard, `MobileStore.systemLoad`):
/// "<server> overloaded · load 4.0×/core, disk 2.3 GB free", and what Shephrd is doing about it. Nothing when it is fine.
/// Read-only: Pause all / Resume all stay on the Mac.
struct LoadBanner: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        if let l = store.systemLoad, l.level == .overloaded || l.manualPause || l.slots.isFull || !l.slots.queue.isEmpty {
            let server = store.connection?.displayName ?? "The server"
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: l.manualPause ? "pause.circle.fill" : "flame.fill")
                    .foregroundStyle(HomeTone.warning)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(l.manualPause ? "Agents paused on \(server)" : l.level == .overloaded ? "\(server) overloaded" : "Local agents: \(l.slots.label)")
                        .font(.subheadline.weight(.semibold))
                    Text(detail(l))
                        .font(.footnote)
                        .foregroundStyle(Theme.text2)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(l.slots.queue) { q in
                        HStack {
                            Text("#\(q.position) \(q.label)\(q.localOnly.map { " · local only (\($0.reason))" } ?? "")").font(.footnote).lineLimit(2)
                            Spacer(minLength: 0)
                            if q.canMoveToCloud { Button("Cloud") { Task { await store.slotQueueAction("move-to-cloud", q) } } }
                            Button("Cancel", role: .destructive) { Task { await store.slotQueueAction("cancel", q) } }
                        }
                        .buttonStyle(.borderless)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(14)
            .card(radius: Theme.Radius.card)
            .padding(.horizontal, Theme.Space.margin)
            .accessibilityElement(children: .combine)
            // The banner slides in when the Mac overloads or pauses and leaves when it is fine again.
            .motion(value: l.slots.queue.map(\.position))
            .motionTransition(Motion.item)
        }
    }

    private func detail(_ l: SystemLoad) -> String {
        var parts: [String] = []
        if !l.slots.queue.isEmpty { parts.append("\(l.slots.queue.count) waiting for a local slot; they start by themselves") }
        parts += [l.reasons.isEmpty ? "CPU \(l.cpuLabel) per core · disk \(l.diskLabel) free" : l.reasons.joined(separator: ", ")]
        if !l.paused.isEmpty { parts.append("\(l.paused.count) \(l.paused.count == 1 ? "agent" : "agents") asked to pause heavy work") }
        if !l.queue.isEmpty { parts.append("\(l.queue.count) queued until load drops") }
        return parts.joined(separator: ". ") + "."
    }
}
