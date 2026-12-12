import AppKit
import SwiftUI

/// "Prod watch" in a Workspace's right column, under Automations: this Workspace's data sources as chips and its anomalies
/// (state, severity, count, summary, first and last seen), read from `GET /prodwatch`. Connect, Not this one, Disconnect and Allow again are on a
/// chip's context menu (the full rows are in Settings → Prod watch). Empty states say which of "off", "nothing detected" and "all quiet" it is.
struct WorkspaceProdWatchSection: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    @State private var model: ProdWatchModel
    var workspace: Workspace
    /// Inside the side drawer: its section header carries the title, the count and the mode, so none here.
    var embedded = false
    /// Anomalies shown before "Show all" (a Workspace with dozens of open ones).
    static let shownAnomalies = 4
    @State private var showAllAnomalies = false

    /// `--render-workspace-prodwatch` passes the response in, since `.task` doesn't run off screen. The drawer passes the
    /// model it shares with the top bar's chip (which shows the mode), so both read one response.
    init(workspace: Workspace, initial: ProdWatchResponse? = nil, model: ProdWatchModel? = nil, embedded: Bool = false) {
        self.workspace = workspace
        self.embedded = embedded
        _model = State(initialValue: model ?? ProdWatchModel(initial))
    }

    var body: some View {
        let sources = model.sources(in: workspace.id)
        let anomalies = model.anomalies(in: workspace.id)
        let mode = model.response?.settings.mode
        VStack(alignment: .leading, spacing: 0) {
            if !embedded {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Prod watch").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    if !anomalies.isEmpty {
                        Text("\(anomalies.count)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
                            .contentTransition(.numericText())
                    }
                    Spacer()
                    if let mode { Text(mode.title).font(Theme.font(12.5)).foregroundStyle(Theme.text) }
                }
                .padding(.bottom, 12)
                Rectangle().fill(Theme.line).frame(height: 1)
            }

            if let e = model.error, model.response == nil {
                Text(e).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 16)
            } else if model.response == nil {
                ProgressView().controlSize(.small).padding(.vertical, 16)
            } else {
                if sources.isEmpty {
                    Text("No data sources found in this repo.").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(.vertical, 14)
                } else {
                    ProdWatchFlow {
                        ForEach(sources) { s in
                            DataSourceChip(source: s)
                                .contextMenu { DataSourceActions(model: model, source: s, disabled: rendering) }
                        }
                    }.padding(.vertical, 12)
                }
                Rectangle().fill(Theme.line).frame(height: 1)
                if anomalies.isEmpty {
                    Text(emptyAnomalies(mode: mode, sources: sources)).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                        .fixedSize(horizontal: false, vertical: true).padding(.vertical, 14)
                } else {
                    let capped = !showAllAnomalies && anomalies.count > Self.shownAnomalies
                    ForEach(capped ? Array(anomalies.prefix(Self.shownAnomalies)) : anomalies) { a in
                        AnomalyRow(anomaly: a)
                        Rectangle().fill(Theme.line).frame(height: 1)
                    }
                    if anomalies.count > Self.shownAnomalies {
                        Button { withAnimation(DrawerMotion.content) { showAllAnomalies.toggle() } } label: {
                            Text(capped ? "Show all \(anomalies.count)" : "Show fewer").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                                .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .task(id: workspace.id) { if !rendering { await model.load(store) } }
        .sheet(item: $model.connecting) { s in ProdWatchConnectSheet(model: model, source: s).environment(store) }
    }

    private func emptyAnomalies(mode: ProdWatchMode?, sources: [DataSource]) -> String {
        switch mode {
        case .off: return "Prod watch is off. Turn it on in Settings → Prod watch."
        case .detectOnly: return "Detect-only: anomalies aren't watched until Prod watch is On."
        default: return sources.contains { $0.status == .connected } ? "No anomalies. All quiet." : "No anomalies. Connect a source to watch it."
        }
    }
}

/// One anomaly: severity dot, summary, then state, kind, count and first / last seen.
private struct AnomalyRow: View {
    var anomaly: Anomaly

    var body: some View {
        let a = anomaly
        HStack(alignment: .top, spacing: 10) {
            Circle().fill(a.severity.color).frame(width: 7, height: 7).padding(.top, 5).help("\(a.severity.rawValue) severity")
            VStack(alignment: .leading, spacing: 5) {
                Text(a.summary).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    ProdWatchChip(text: a.state.title, color: a.state.color)
                    Text("\(a.kind.title) · \(a.count)×").font(Theme.font(12)).foregroundStyle(Theme.text)
                }
                Text("first \(ProdWatchTime.ago(a.firstSeen)) · last \(ProdWatchTime.ago(a.lastSeen))").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                if let url = a.prUrl ?? a.issueUrl, let link = URL(string: url) {
                    Link(a.prUrl != nil ? "Fix PR" : "Issue", destination: link).font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 12)
    }
}

/// `--render-workspace-prodwatch <dir>`: the Workspace page's Prod watch section off screen from fixtures (dark), then exits.
/// - `1-anomalies.png`: On, with an open, a researching, a fix-ready and an issue-opened anomaly.
/// - `2-detect-only.png`: Detect-only, sources only (a connected, a declined, an errored and a detected one).
/// - `3-empty.png`: a Workspace with nothing detected.
/// - `4-off.png`: Prod watch off.
@MainActor
enum WorkspaceProdWatchSnapshot {
    static let width: CGFloat = 340

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        guard let ws = store.workspaces.first(where: { $0.id == "wA" }), let quiet = store.workspaces.first(where: { $0.id == "wB" }) else { exit(1) }
        var off = ProdWatchFixtures.detectOnly()
        off.settings.mode = .off
        draw("1-anomalies", ws, ProdWatchFixtures.withAnomalies(), store, out)
        draw("2-detect-only", ws, ProdWatchFixtures.detectOnly(), store, out)
        draw("3-empty", quiet, ProdWatchFixtures.empty(), store, out)
        draw("4-off", quiet, off, store, out)
        exit(0)
    }

    private static func draw(_ name: String, _ ws: Workspace, _ response: ProdWatchResponse, _ store: AppStore, _ out: URL) {
        let view = WorkspaceProdWatchSection(workspace: ws, initial: response)
            .padding(14).frame(width: width, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, RenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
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
}
