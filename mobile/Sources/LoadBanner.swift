import SwiftUI

/// The Overview's banner when the Mac is overloaded or every agent is paused (the load guard, `MobileStore.systemLoad`):
/// "<server> overloaded · load 4.0×/core, disk 2.3 GB free", and what Shephrd is doing about it. Nothing when it is fine.
/// Read-only: Pause all / Resume all stay on the Mac.
struct LoadBanner: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        if let l = store.systemLoad, l.level == .overloaded || l.manualPause {
            let server = store.connection?.displayName ?? "The server"
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: l.manualPause ? "pause.circle.fill" : "flame.fill")
                    .foregroundStyle(Theme.needs)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(l.manualPause ? "Agents paused on \(server)" : "\(server) overloaded")
                        .font(.subheadline.weight(.semibold))
                    Text(detail(l))
                        .font(.footnote)
                        .foregroundStyle(Theme.text2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(14)
            .card(radius: Theme.Radius.group)
            .padding(.horizontal, Theme.Space.margin)
            .accessibilityElement(children: .combine)
        }
    }

    private func detail(_ l: SystemLoad) -> String {
        var parts = [l.reasons.isEmpty ? "CPU \(l.cpuLabel) per core · disk \(l.diskLabel) free" : l.reasons.joined(separator: ", ")]
        if !l.paused.isEmpty { parts.append("\(l.paused.count) \(l.paused.count == 1 ? "agent" : "agents") asked to pause heavy work") }
        if !l.queue.isEmpty { parts.append("\(l.queue.count) queued until load drops") }
        return parts.joined(separator: ". ") + "."
    }
}
