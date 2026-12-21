import SwiftUI

/// The popover: the level and why, CPU / thermal / memory / disk, the heaviest agents, queued launches, warnings, and
/// Pause all / Resume all.
struct LoadDetailsView: View {
    @Environment(AppStore.self) private var store
    var load: SystemLoad
    /// The pinned item the user is deciding to send to a box anyway.
    @State private var overrideItem: SlotQueueItem?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: LoadStyle.symbol(load)).foregroundStyle(LoadStyle.color(load))
                Text(LoadStyle.title(load)).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Spacer(minLength: 0)
            }
            if !load.reasons.isEmpty {
                Text(load.reasons.joined(separator: " · ")).font(Theme.font(12)).foregroundStyle(LoadStyle.color(load))
            }

            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                stat("CPU", "\(load.cpuLabel) per core · load \(String(format: "%.1f", load.cpu.load1)) on \(load.cpu.cores) cores")
                stat("Thermal", load.thermalLabel + (load.thermal.source == "app" ? "" : load.thermal.source.map { " (\($0))" } ?? ""))
                stat("Memory", (load.memory ?? "—").capitalized)
                stat("Disk", "\(load.diskLabel) free of \(SystemLoad.gigabytes(load.disk.totalBytes))")
                stat("Simulators", "\(load.simulators.booted) booted\(load.simulators.lockHeld ? " · lock held" : "")")
            }

            let heavy = Array(load.panes.filter { $0.cpu >= 1 }.prefix(4))
            if !heavy.isEmpty {
                section("Heaviest")
                ForEach(heavy) { p in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(Int(p.cpu))%").font(Theme.mono(11.5)).foregroundStyle(Theme.textStrong).frame(width: 44, alignment: .trailing)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 6) {
                                Text(p.agent ?? p.paneId ?? "Not an agent").font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                                if let id = p.paneId, load.paused.contains(id) {
                                    Text("paused").font(Theme.font(10.5, .medium)).foregroundStyle(Theme.warning)
                                }
                            }
                            Text(p.processSummary).font(Theme.font(11)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                    }
                }
            }

            if load.slots.limit > 0 {
                section("Local agents: \(load.slots.label)")
                HStack(spacing: 8) {
                    Stepper("Local agents at once: \(load.slots.limit)", value: Binding(get: { load.slots.limit }, set: { n in Task { await store.setLocalAgentLimit(n) } }), in: 1...32)
                        .font(Theme.font(12)).foregroundStyle(Theme.textStrong)
                    if load.slots.custom {
                        Button("Default (\(load.slots.defaultLimit))") { Task { await store.setLocalAgentLimit(nil) } }.controlSize(.small)
                    }
                }
                Text("Over the limit, new Sessions, Projects and Workers wait in line and start when one finishes. Agents Shephrd didn't start count too.")
                    .font(Theme.font(11)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
                let released = load.slots.agents.filter { $0.counted == false }
                if !released.isEmpty {
                    Text("\(released.count) open \(released.count == 1 ? "agent doesn't" : "agents don't") hold a slot: " + released.compactMap(\.released).joined(separator: ", ") + ". Nothing is closed.")
                        .font(Theme.font(11)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
                }
                ForEach(load.slots.queue) { q in
                    HStack(spacing: 8) {
                        Label("#\(q.position) \(q.label)", systemImage: q.kind == "project" ? "folder" : "rectangle.stack")
                            .font(Theme.font(12)).foregroundStyle(Theme.textStrong).lineLimit(1)
                        Spacer(minLength: 0)
                        if q.moving == true {
                            Label("Moving to the cloud…", systemImage: "icloud.and.arrow.up").font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                        } else {
                            if q.canMoveToCloud { Button("Move to cloud") { Task { await store.slotQueueAction("move-to-cloud", q) } }.controlSize(.small) }
                            if q.canOverrideToCloud == true { Button("Run in cloud anyway…") { overrideItem = q }.controlSize(.small) }
                            Button("Cancel") { Task { await store.slotQueueAction("cancel", q) } }.controlSize(.small)
                        }
                    }
                    Text(q.localOnly.map { "Local only (\($0.reason)). \(q.reason)" } ?? q.reason).font(Theme.font(11)).foregroundStyle(Theme.textFaint).lineLimit(3)
                }
            }

            if !load.queue.isEmpty {
                section("Queued until load drops")
                ForEach(load.queue) { q in
                    Label(q.label, systemImage: q.kind == "project" ? "folder" : "rectangle.stack")
                        .font(Theme.font(12)).foregroundStyle(Theme.textStrong)
                }
            }

            if !load.warnings.isEmpty {
                section("Warnings")
                ForEach(load.warnings, id: \.self) { w in
                    Label(w, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                }
            }

            Divider()
            HStack(spacing: 8) {
                Button("Pause all", systemImage: "pause.circle") { Task { await store.pauseAllAgents() } }
                    .disabled(load.manualPause || store.loadActionBusy)
                Button("Resume all", systemImage: "play.circle") { Task { await store.resumeAllAgents() } }
                    .disabled((!load.manualPause && load.paused.isEmpty) || store.loadActionBusy)
                Spacer(minLength: 0)
            }
            .controlSize(.small)
            Text("Pausing asks agents to hold builds, tests and simulators. Nothing is killed.")
                .font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .frame(width: 340, alignment: .leading)
        .background(Theme.surface)
        .alert("Run in the cloud anyway?", isPresented: Binding(get: { overrideItem != nil }, set: { if !$0 { overrideItem = nil } })) {
            Button("Run in cloud") { if let q = overrideItem { Task { await store.slotQueueAction("move-to-cloud", q, override: true) } } }
            Button("Keep local", role: .cancel) {}
        } message: {
            Text("\(overrideItem?.label ?? "This Session") was pinned to this Mac: \(overrideItem?.localOnly?.reason ?? "local on purpose"). A box may not have what it needs.")
        }
    }

    private func stat(_ name: String, _ value: String) -> some View {
        GridRow {
            Text(name).font(Theme.font(12)).foregroundStyle(Theme.text)
            Text(value).font(Theme.font(12)).foregroundStyle(Theme.textStrong).monospacedDigit()
        }
    }

    private func section(_ title: String) -> some View {
        Text(title.uppercased()).font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.textFaint).padding(.top, 2)
    }
}
