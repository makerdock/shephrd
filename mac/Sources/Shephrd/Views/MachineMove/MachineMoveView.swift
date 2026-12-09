import SwiftUI

/// Settings → Move: projects from one paired machine to another, in four stages (Machines, Select, Review, Progress).
/// All state is in the shared `MachineMoveStore`: Settings is rebuilt when the key window's server changes, and a
/// transfer outlives its window. In demo mode it draws fixtures and sends nothing.
///
/// Aqua redesign (`design/redesign/mock/app-settings-move.html`): paper and ink. The steps are capsules (the current one
/// ink), the cards hairline (radius 18), primary buttons ink capsules, the rest outlined; a check is an ink square.
/// Going from one stage to the next swaps the page (`Motion.pageSwap`).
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
            if let error = store.error { MoveNote(text: error).motionTransition(Motion.item) }
            // Each stage is its own page inside the pane: the next one fades up as the last one fades out.
            ZStack(alignment: .topLeading) {
                switch store.stage {
                case .machines: MoveMachinesStage(store: store, connections: (store.connections ?? registry.connections).connections).motionTransition(Motion.pageSwap)
                case .select: MoveSelectStage(store: store).motionTransition(Motion.pageSwap)
                case .review: MoveReviewStage(store: store).motionTransition(Motion.pageSwap)
                case .progress: MoveProgressStage(store: store).motionTransition(Motion.pageSwap)
                }
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .motion(Motion.page, value: store.stage)
        .motion(Motion.standard, value: store.error)
    }
}

/// Where in the four stages this is.
/// Aqua redesign: four capsules; the current one is ink (it slides to the next stage), the ones done are plain ink
/// text, the ones ahead muted.
private struct MoveSteps: View {
    @Namespace private var pill
    var stage: MachineMoveStore.Stage
    private let names = ["Machines", "Select", "Review", "Progress"]

    var body: some View {
        HStack(spacing: 4) {
            ForEach(Array(names.enumerated()), id: \.offset) { i, name in
                let current = i == stage.rawValue
                Text(name).font(Theme.font(13, .medium))
                    .foregroundStyle(current ? Theme.onInk : i < stage.rawValue ? Theme.textStrong : Theme.text)
                    .padding(.horizontal, 12).frame(height: 26)
                    .background {
                        if current { Capsule().fill(Theme.ink).matchedGeometryEffect(id: "step", in: pill) }
                    }
            }
        }
        .motion(Motion.standard, value: stage)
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
                .font(Theme.font(14)).foregroundStyle(Theme.text).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .top, spacing: 24) {
                column("From", picked: store.sourceId, taken: store.destinationId) { store.pick(source: $0) }
                column("To", picked: store.destinationId, taken: store.sourceId) { store.pick(destination: $0) }
            }
            if connections.count < 2 {
                Text("This Mac isn't paired with another server yet. Pair one from the server menu in the sidebar, then come back.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Spacer()
                if store.busy { Spinner(size: 13).motionTransition(Motion.item) }
                Button(store.busy ? "Reading both machines…" : "Continue") { Task { await store.openSource() } }
                    .buttonStyle(FolioButtonStyle(kind: .ink))
                    .moveEnabled(store.canContinue)
            }
            .motion(Motion.standard, value: store.busy)
        }
    }

    private func column(_ title: String, picked: String?, taken: String?, pick: @escaping (String) -> Void) -> some View {
        // (Was a filled card of rows with a blue radio; now a section head over hairline rows, the pick an ink radio.)
        VStack(alignment: .leading, spacing: 0) {
            FolioSectionHead(title: title)
            ForEach(connections) { c in
                let why = MachineMoveStore.unavailable(c) ?? (c.id == taken ? "Picked on the other side" : nil)
                Button { pick(c.id) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: c.id == picked ? "largecircle.fill.circle" : "circle").font(.system(size: 14))
                            .foregroundStyle(c.id == picked ? Theme.ink : Theme.icon)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(c.name).font(Theme.font(14, .semibold)).foregroundStyle(why == nil ? Theme.textStrong : Theme.textFaint).lineLimit(1)
                            Text(why ?? store.hostLabel(c)).font(Theme.font(12))
                                .foregroundStyle(MachineMoveStore.unavailable(c) == nil ? Theme.text : Theme.warning).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 2).padding(.vertical, 12)
                    .frame(minHeight: 56)
                    .contentShape(Rectangle())
                }
                .buttonStyle(RowButtonStyle(radius: 0))
                .disabled(why != nil)
                .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
                .accessibilityAddTraits(c.id == picked ? .isSelected : [])
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .motion(Motion.quick, value: picked)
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
                Text("Used on \(source)").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text(usage).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            Text("Space on \(destination)").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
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
                            // (Aqua redesign: what is used is muted, what these projects add is ink; red only when short.)
                            Rectangle().fill(Theme.text).frame(width: g.size.width * used)
                            Rectangle().fill(disk.isShort ? Theme.destructive : Theme.ink).frame(width: disk.required == nil ? 0 : max(3, g.size.width * added))
                        }
                        .clipShape(Capsule())
                        // The meter fills as the estimate arrives or the selection changes.
                        .motion(Motion.page, value: added)
                        .motion(Motion.page, value: used)
                    }
                }
                .frame(height: 8)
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
    /// Aqua redesign: the hairline card (radius 18), no fill of its own, clipped so rows inside keep the corners.
    func moveCard(padding: CGFloat = 16) -> some View {
        self.padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
    }

    /// Disabled, and drawn so: the app's button styles don't dim by themselves.
    /// (`FolioButtonStyle` does dim a disabled button, so this no longer adds its own opacity.)
    func moveEnabled(_ on: Bool) -> some View { disabled(!on) }
}
