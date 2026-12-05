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

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Prod watch looks at where your Workspaces run in production (Sentry, Vercel, Shephrd's own journal, …) and flags what is new or getting worse. The scanner is plain server code with no model on its hot path. Nothing is ever merged or deployed for you.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)

            section("Switch") {
                Picker("Prod watch", selection: modeBinding) {
                    Text("Off").tag(ProdWatchMode.off)
                    Text("Detect-only").tag(ProdWatchMode.detectOnly)
                    Text("On").tag(ProdWatchMode.on)
                }
                .pickerStyle(.segmented).labelsHidden().frame(width: 320)
                .disabled(busy || model.response == nil)
                Text(settings.mode.note).font(Theme.font(12)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            }

            section("Limits") {
                capRow("Research Sessions per day", value: capBinding(\.researchPerDay), range: 0...20)
                capRow("Anomaly cards per Workspace per day", value: capBinding(\.cardsPerWorkspacePerDay), range: 0...20)
                if let b = model.response?.state.budget {
                    Text("Today: \(b.researchSessions) of \(settings.caps.researchPerDay) research Sessions, \(b.cards) cards.")
                        .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
                Text("Extra anomalies go into one digest card.").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            }

            section("Data sources") {
                if model.response == nil, model.error == nil {
                    ProgressView().controlSize(.small)
                } else if workspaces.isEmpty {
                    Text("No Workspaces open.").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                } else {
                    ForEach(workspaces, id: \.id) { w in workspaceBlock(w) }
                    if !ProdWatchActions.available {
                        Text(ProdWatchActions.note).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    }
                }
            }

            if let message = error ?? model.error {
                Text(message).font(Theme.font(12)).foregroundStyle(Theme.warning).textSelection(.enabled)
            }
        }
        .padding(20)
        .frame(width: 600, alignment: .leading)
        .frame(minHeight: 420, alignment: .top)
        .task(id: store.serverId) { if !snapshot { await model.load(store) } }
    }

    private func workspaceBlock(_ w: (id: String, name: String)) -> some View {
        let sources = model.sources(in: w.id)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(w.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                Spacer()
                Button { rescan(w.id) } label: { Label("Rescan", systemImage: "arrow.clockwise") }
                    .controlSize(.small)
                    .disabled(!ProdWatchActions.available || busy)
                    .help(ProdWatchActions.available ? "Look for data sources in this repo again" : ProdWatchActions.note)
            }
            if sources.isEmpty {
                Text("No data sources detected in this Workspace.").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            } else {
                ForEach(sources) { s in sourceRow(s) }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.ink1, in: RoundedRectangle(cornerRadius: Theme.radiusMd))
    }

    private func sourceRow(_ s: DataSource) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(s.kind.title).font(Theme.font(13)).foregroundStyle(s.status == .declined ? Theme.textFaint : Theme.textStrong)
                ProdWatchChip(text: s.status.title, color: s.status.color)
                Spacer()
                if s.status == .declined {
                    Button("Allow again") { undecline(s) }
                        .controlSize(.small)
                        .disabled(!ProdWatchActions.available || busy)
                        .help(ProdWatchActions.available ? "Offer to connect \(s.kind.title) again" : ProdWatchActions.note)
                } else if let at = s.lastScanAt {
                    Text("scanned \(ProdWatchTime.ago(at))").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                }
            }
            if let e = s.error {
                Text(e).font(Theme.font(12)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            } else if let first = s.evidence.first {
                Text(first + (s.evidence.count > 1 ? " (+\(s.evidence.count - 1))" : "")).font(Theme.mono(11)).foregroundStyle(Theme.textFaint).lineLimit(1)
            }
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            content()
        }
    }

    private func capRow(_ title: String, value: Binding<Int>, range: ClosedRange<Int>) -> some View {
        Stepper(value: value, in: range) {
            HStack {
                Text(title).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                Spacer()
                Text("\(value.wrappedValue)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text).monospacedDigit()
            }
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

    private func rescan(_ workspaceId: String) {
        guard ProdWatchActions.available, !snapshot else { return }
        run { _ = try await store.api.rescanDataSources(workspaceId: workspaceId); await model.load(store) }
    }

    private func undecline(_ s: DataSource) {
        guard ProdWatchActions.available, !snapshot else { return }
        run { _ = try await store.api.undeclineDataSource(id: s.id); await model.load(store) }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        Task {
            defer { busy = false }
            do { try await work(); error = nil } catch { self.error = error.localizedDescription }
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
                .environment(\.renderingSnapshot, true).background(Theme.surface).environment(\.colorScheme, .dark))
            host.appearance = NSAppearance(named: .darkAqua)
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
