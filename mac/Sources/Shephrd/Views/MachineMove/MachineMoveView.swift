import SwiftUI

/// Settings → Move: projects from one paired machine to another, in four stages (Machines, Select, Review, Progress).
/// All state is in the shared `MachineMoveStore`: Settings is rebuilt when the key window's server changes, and a
/// transfer outlives its window. In demo mode it draws fixtures and sends nothing.
struct MachineMoveView: View {
    @Environment(StoreRegistry.self) private var registry
    @Environment(\.renderingSnapshot) private var rendering
    @State private var store: MachineMoveStore

    init(store: MachineMoveStore? = nil) { _store = State(initialValue: store ?? .shared) }

    var body: some View {
        // A ScrollView draws nothing off screen.
        Group { if rendering { content } else { ScrollView { content } } }
            .frame(width: SettingsMetrics.paneWidth)
            .frame(minHeight: 500, alignment: .top)
            .task {
                guard !rendering else { return }
                if registry.demo { return MachineMoveFixtures.showDemo(in: store) }
                store.attach(registry.connections, demo: false)
                await store.watch()
            }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            MoveSteps(stage: store.stage)
            if let error = store.error { MoveNote(text: error) }
            switch store.stage {
            case .machines: MoveMachinesStage(store: store, connections: (store.connections ?? registry.connections).connections)
            case .select: MoveSelectStage(store: store)
            case .review: MoveReviewStage(store: store)
            case .progress: MoveProgressStage(store: store)
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Where in the four stages this is.
private struct MoveSteps: View {
    var stage: MachineMoveStore.Stage
    private let names = ["Machines", "Select", "Review", "Progress"]

    var body: some View {
        HStack(spacing: 8) {
            ForEach(Array(names.enumerated()), id: \.offset) { i, name in
                if i > 0 { Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.iconFaint) }
                Text(name).font(Theme.font(13, i == stage.rawValue ? .semibold : .regular))
                    .foregroundStyle(i == stage.rawValue ? Theme.textStrong : Theme.textFaint)
            }
        }
        .accessibilityElement()
        .accessibilityLabel("Step \(stage.rawValue + 1) of 4: \(names[stage.rawValue])")
    }
}

// MARK: - Machines

private struct MoveMachinesStage: View {
    var store: MachineMoveStore
    var connections: [ServerConnection]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Move projects with their Sessions, plans, memory and unpushed work to another machine. Everything goes through this Mac. The source is archived only once the other machine has verified it, and its files stay where they are.")
                .font(Theme.font(13)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .top, spacing: 14) {
                column("From", picked: store.sourceId, taken: store.destinationId) { store.pick(source: $0) }
                column("To", picked: store.destinationId, taken: store.sourceId) { store.pick(destination: $0) }
            }
            if connections.count < 2 {
                Text("This Mac isn't paired with another server yet. Pair one from the server menu in the sidebar, then come back.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Spacer()
                if store.busy { Spinner(size: 13) }
                Button(store.busy ? "Reading both machines…" : "Continue") { Task { await store.openSource() } }
                    .buttonStyle(PrimaryButtonStyle())
                    .moveEnabled(store.canContinue)
            }
        }
    }

    private func column(_ title: String, picked: String?, taken: String?, pick: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            VStack(spacing: 0) {
                ForEach(connections) { c in
                    let why = MachineMoveStore.unavailable(c) ?? (c.id == taken ? "Picked on the other side" : nil)
                    Button { pick(c.id) } label: {
                        HStack(spacing: 10) {
                            Image(systemName: c.id == picked ? "largecircle.fill.circle" : "circle").font(.system(size: 13))
                                .foregroundStyle(c.id == picked ? Theme.accent : Theme.icon)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(c.name).font(Theme.font(13, .medium)).foregroundStyle(why == nil ? Theme.textStrong : Theme.textFaint).lineLimit(1)
                                Text(why ?? store.hostLabel(c)).font(Theme.font(11.5))
                                    .foregroundStyle(MachineMoveStore.unavailable(c) == nil ? Theme.text : Theme.warning).lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RowButtonStyle(radius: 0))
                    .disabled(why != nil)
                    .accessibilityAddTraits(c.id == picked ? .isSelected : [])
                }
            }
            .moveCard(padding: 0)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}

// MARK: - Shared pieces

/// Something the user should read before going on.
struct MoveNote: View {
    var text: String
    var tint: Color = Theme.warning

    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(tint)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
    }
}

/// The meter under its title, the same on Select, Review and Progress. `source` adds what the projects take there.
struct MoveSpaceCard: View {
    var disk: MoveDisk
    var destination: String
    var source: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let source, let usage = disk.totalUsageWords(on: source) {
                Text("Used on \(source)").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text(usage).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            Text("Space on \(destination)").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            MoveDiskMeter(disk: disk, name: destination)
        }
        .moveCard()
    }
}

/// The destination's disk: what it uses now, and what these projects would add.
struct MoveDiskMeter: View {
    var disk: MoveDisk
    var name: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let free = disk.free, let total = disk.total, total > 0 {
                GeometryReader { g in
                    let used = Double(max(0, total - free)) / Double(total)
                    let added = min(1 - used, Double(disk.required ?? 0) / Double(total))
                    ZStack(alignment: .leading) {
                        Capsule().fill(Theme.ink3)
                        HStack(spacing: 0) {
                            Rectangle().fill(Theme.textFaint).frame(width: g.size.width * used)
                            Rectangle().fill(disk.isShort ? Theme.destructive : Theme.accent).frame(width: disk.required == nil ? 0 : max(3, g.size.width * added))
                        }
                        .clipShape(Capsule())
                    }
                }
                .frame(height: 6)
                .accessibilityHidden(true)
                Text(words(free)).font(Theme.font(12)).foregroundStyle(disk.isShort ? Theme.destructive : Theme.text).fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Free space on \(name) isn't known yet.").font(Theme.font(12)).foregroundStyle(Theme.text)
            }
        }
    }

    private func words(_ free: Int64) -> String {
        let has = "\(name) has \(MoveDisk.text(free)) free."
        guard let required = disk.required else { return has }
        let need = "\(has) These projects need about \(MoveDisk.text(required)) (estimate\(disk.isUpperBound ? ", upper bound: some share one repo" : ""))."
        return disk.isShort ? "\(need) That is \(MoveDisk.text(required - free)) too much." : need
    }
}

extension View {
    /// The settings card look.
    func moveCard(padding: CGFloat = 14) -> some View {
        self.padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.chrome)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusWindow))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
    }

    /// Disabled, and drawn so: the app's button styles don't dim by themselves.
    func moveEnabled(_ on: Bool) -> some View { disabled(!on).opacity(on ? 1 : 0.4) }
}
