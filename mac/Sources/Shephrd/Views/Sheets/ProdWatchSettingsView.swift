import AppKit
import SwiftUI

/// Settings → Prod watch: the mode (Off / Detect-only / On), each Workspace's data sources with their status, and the two
/// caps (`GET /prodwatch`, `PUT /prodwatch/settings`; docs/API.md "Prod watch", docs/adr/0007-prod-watch.md). The server
/// enforces all of it. The phone has no route to change any of this.
struct ProdWatchSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var model: ProdWatchModel
    @State private var busy = false
    @State private var error: String?
    /// Off-screen renders pass the response in (`--render-prodwatch-settings`), since `.task` doesn't run there.
    private let snapshot: Bool
    private let workspaceOverride: [(id: String, name: String)]?

    init(initial: ProdWatchResponse? = nil, workspaces: [(id: String, name: String)]? = nil) {
        snapshot = initial != nil
        workspaceOverride = workspaces
        _model = State(initialValue: ProdWatchModel(initial))
    }

    private var settings: ProdWatchSettings { model.response?.settings ?? .defaults }
    private var workspaces: [(id: String, name: String)] { workspaceOverride ?? store.workspaces.map { ($0.id, $0.displayName) } }

    /// The status sentence's strong word, and a short clause that fits its one line (the mode's whole note leads the
    /// paragraph under it).
    private var modeTitle: String {
        switch settings.mode {
        case .on: "On."
        case .detectOnly: "Detect-only."
        case .off: "Off."
        case .unknown: ""
        }
    }

    private var modeShort: String {
        switch settings.mode {
        case .on: "It scans connected sources and cards what is new or worse."
        case .detectOnly: "It finds data sources and offers to connect them."
        case .off: "Nothing is scanned."
        case .unknown: ""
        }
    }

    var body: some View {
        // Aqua redesign: the switch is the page's header control and its note the status sentence.
        SettingsPage(status: SettingsStatusText.make(modeTitle, modeShort),
                     lead: settings.mode.note + " Prod watch looks at where your Workspaces run in production (Sentry, Vercel, Shephrd's own journal, …) and flags what is new or getting worse. The scanner is plain server code with no model on its hot path. Nothing is ever merged or deployed for you.",
                     controls: {
                         SettingsSegmented("Prod watch", selection: modeBinding,
                                           options: [(ProdWatchMode.off, "Off"), (.detectOnly, "Detect-only"), (.on, "On")])
                             .disabled(busy || model.response == nil)
                     }) {

            SettingsSection(title: "Limits", footer: [model.response.map { "Today: \($0.state.budget.researchSessions) of \(settings.caps.researchPerDay) research Sessions, \($0.state.budget.cards) cards." }, "Extra anomalies go into one digest card."].compactMap { $0 }.joined(separator: " ")) {
                capRow("Research Sessions per day", value: capBinding(\.researchPerDay), range: 0...20)
                capRow("Anomaly cards per Workspace per day", value: capBinding(\.cardsPerWorkspacePerDay), range: 0...20)
            }

            if model.response == nil, model.error == nil {
                SettingsSection(title: "Data sources") { SettingsSkeleton(rows: 2) }
            } else if workspaces.isEmpty {
                SettingsSection(title: "Data sources") { SettingsRow(icon: "tray", title: "No Workspaces open", tone: Theme.textFaint) }
            } else {
                ForEach(workspaces, id: \.id) { w in workspaceBlock(w) }
            }

            if let message = error ?? model.actionError ?? model.error {
                SettingsNotice(text: message)
            }
        }
        .motion(value: model.response == nil)
        .motion(value: error ?? model.actionError ?? model.error)
        .task(id: store.serverId) { if !snapshot { await model.load(store) } }
        .sheet(item: $model.connecting) { s in ProdWatchConnectSheet(model: model, source: s).environment(store) }
    }

    private func workspaceBlock(_ w: (id: String, name: String)) -> some View {
        let sources = model.sources(in: w.id)
        return SettingsSection(title: w.name, detail: "data sources") {
            if sources.isEmpty {
                SettingsRow(icon: "tray", title: "No data sources detected", subtitle: "Rescan after adding Sentry, Vercel or a journal to this repo.") { rescan(w.id) }
            } else {
                ForEach(sources) { s in sourceRow(s) }
                SettingsRow(title: "Look for data sources again", tone: Theme.text) { rescan(w.id) }
            }
        }
    }

    private func rescan(_ id: String) -> some View {
        Button("Rescan") { Task { await model.rescan(id, store) } }
            .disabled(snapshot || model.busy.contains(id))
    }

    private func sourceRow(_ s: DataSource) -> some View {
        let sub: String? = s.error ?? s.evidence.first.map { $0 + (s.evidence.count > 1 ? " (+\(s.evidence.count - 1))" : "") }
        return SettingsRow(icon: "externaldrive.connected.to.line.below", title: s.kind.title,
                           subtitle: [sub, s.lastScanAt.flatMap { s.status == .declined ? nil : "scanned \(ProdWatchTime.ago($0))" }].compactMap { $0 }.joined(separator: " · ").nilIfEmpty,
                           tone: s.status == .declined ? Theme.textFaint : Theme.textStrong) {
            HStack(spacing: 8) {
                ProdWatchChip(text: s.status.title, color: s.status.color)
                DataSourceActions(model: model, source: s, disabled: snapshot)
            }
        }
    }

    private func capRow(_ title: String, value: Binding<Int>, range: ClosedRange<Int>) -> some View {
        SettingsRow(title: title) {
            SettingsStepper(title, value: value, in: range)
        }
        .disabled(busy || model.response == nil)
    }

    private var modeBinding: Binding<ProdWatchMode> {
        Binding(get: { settings.mode }, set: { mode in save(ProdWatchSettingsUpdate(mode: mode)) })
    }

    private func capBinding(_ key: WritableKeyPath<ProdWatchCaps, Int>) -> Binding<Int> {
        Binding(get: { settings.caps[keyPath: key] }, set: { n in
            var caps = settings.caps
            caps[keyPath: key] = n
            save(ProdWatchSettingsUpdate(caps: caps))
        })
    }

    private func save(_ update: ProdWatchSettingsUpdate) {
        if snapshot { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let saved = try await store.api.setProdWatchSettings(update)
                model.response?.settings = saved
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// `--render-prodwatch-settings <dir>`: Settings → Prod watch off screen from fixtures (dark: the app's theme is dark only), then exits.
/// - `1-detect-only.png`: the default mode, with a connected, a declined and an errored source.
/// - `2-empty.png`: nothing detected.
/// - `3-on.png`: Prod watch on, with today's budget.
@MainActor
enum ProdWatchSettingsSnapshot {
    static let workspaces: [(id: String, name: String)] = [("wA", "capacitr-app"), ("wC", "levanto-sage")]

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        func draw(_ name: String, _ response: ProdWatchResponse) {
            let store = AppStore(demo: true)
            let host = NSHostingView(rootView: ProdWatchSettingsView(initial: response, workspaces: workspaces).environment(store)
                .environment(\.renderingSnapshot, true).environment(\.settingsTitle, "Prod watch").background(Theme.sheet).environment(\.colorScheme, SnapshotLook.scheme))
            host.appearance = SnapshotLook.appearance
            host.frame = NSRect(origin: .zero, size: host.fittingSize)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
            host.cacheDisplay(in: host.bounds, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
            print(name)
        }
        draw("1-detect-only", ProdWatchFixtures.detectOnly())
        draw("2-empty", ProdWatchFixtures.empty())
        draw("3-on", ProdWatchFixtures.withAnomalies())
        exit(0)
    }
}
