import SwiftUI

/// The sidebar footer's load lines (`FleetSummary`): "Mac overloaded" coloured by the load guard's level, over
/// "CPU 4.0× · Thermal OK · Disk 2.3 GB". On a remote server's window it names that server ("box-prod overloaded",
/// "box-prod's load"): the reading is the server's machine, not this Mac. Opens `LoadDetailsView` (what's heavy, what's queued,
/// the warnings, Pause all / Resume all). Hidden until the server sends a reading (an older server has none).
struct LoadIndicator: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        @Bindable var store = store
        if let load = store.systemLoad {
            let machine = LoadStyle.machine(remote: store.isRemote, name: store.serverName)
            // Aqua redesign (the mock's footer, "… · load OK"): while the load is fine it is one muted line and the
            // numbers wait in the tooltip and the popover; the symbol, the colour and the numbers show once it isn't.
            let calm = load.level == .ok && !load.manualPause
            Button { store.showLoadDetails.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if !calm {
                        Image(systemName: LoadStyle.symbol(load))
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(LoadStyle.color(load))
                            .motionTransition(Motion.item)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(LoadStyle.short(load, machine: machine))
                            .font(Theme.font(12))
                            .foregroundStyle(load.level == .ok && !load.manualPause ? Theme.text : LoadStyle.color(load))
                        // Symbols for thermal and disk keep it on one line at sidebar width; VoiceOver reads `stats`.
                        if !calm {
                            HStack(spacing: 4) {
                                Text("CPU \(load.cpuLabel) ·")
                                Image(systemName: "thermometer.medium").font(.system(size: 9.5))
                                Text("\(load.thermalLabel) ·")
                                Image(systemName: "internaldrive").font(.system(size: 9.5))
                                Text(load.diskLabel)
                            }
                            .font(Theme.mono(10.5))
                            .foregroundStyle(Theme.textFaint)
                            .monospacedDigit()
                            .motionTransition(Motion.item)
                        }
                    }
                    .lineLimit(1)
                }
                .contentShape(Rectangle())
                .motion(value: calm)
            }
            .buttonStyle(.plain)
            .help(load.reasons.isEmpty ? "\(LoadStyle.whose(remote: store.isRemote, name: store.serverName)): \(LoadStyle.stats(load))" : load.reasons.joined(separator: ", "))
            .accessibilityLabel("\(LoadStyle.title(load, machine: machine)). \(LoadStyle.stats(load))")
            .popover(isPresented: $store.showLoadDetails, arrowEdge: .trailing) {
                LoadDetailsView(load: load)
            }
        }
    }
}
