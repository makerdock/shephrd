import AppKit
import SwiftUI

/// Connect / Not this one / Disconnect / Allow again for one data source (docs/API.md "Prod watch"). Used on the Settings
/// rows and, as a context menu, on the Workspace section's chips. Detected → Connect, Not this one; connected or errored →
/// Disconnect (an errored one also Retry, which rescans); declined → Allow again.
struct DataSourceActions: View {
    @Environment(AppStore.self) private var store
    var model: ProdWatchModel
    var source: DataSource
    var disabled = false

    var body: some View {
        let s = source
        let off = disabled || model.busy.contains(s.id) || model.busy.contains(s.workspaceId)
        HStack(spacing: 6) {
            switch s.status {
            case .detected, .unknown:
                Button("Connect") { model.connecting = s }
                    .controlSize(.small).buttonStyle(.borderedProminent)
                    .disabled(off || !ProdWatchModel.connectable(s.kind))
                    .help(ProdWatchModel.connectable(s.kind) ? "Connect \(s.kind.title) read-only" : "\(s.kind.title) can't be connected yet")
                Button("Not this one") { Task { await model.decline(s, store) } }
                    .controlSize(.small).disabled(off).help("Don't offer \(s.kind.title) for this Workspace")
            case .connected:
                Button("Disconnect") { Task { await model.disconnect(s, store) } }
                    .controlSize(.small).disabled(off).help("Forget the connection. A saved key stays in Keys & secrets")
            case .error:
                Button("Retry") { Task { await model.rescan(s.workspaceId, store) } }
                    .controlSize(.small).disabled(off).help("Look at this repo again")
                Button("Disconnect") { Task { await model.disconnect(s, store) } }
                    .controlSize(.small).disabled(off)
            case .declined:
                Button("Allow again") { Task { await model.undecline(s, store) } }
                    .controlSize(.small).disabled(off).help("Offer to connect \(s.kind.title) again")
            }
        }
    }
}

/// The Connect sheet: Composio (sign-in in the browser) where the kind has a toolkit, or an API key. The key is never
/// entered here: "API key" makes the server open its `request_secret` card (secure paste field on Needs you, listed in
/// Settings → Keys & secrets). After either, the sheet watches the source's status until it reads connected.
struct ProdWatchConnectSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.renderingSnapshot) private var renderingSnapshot
    var model: ProdWatchModel
    var source: DataSource

    enum Step: Equatable { case choose, signIn(String), key([String]) }
    @State private var step: Step
    @State private var working = false

    /// `step` starts the sheet past the choice; only `--render-prodwatch-connect` passes it.
    init(model: ProdWatchModel, source: DataSource, step: Step = .choose) {
        self.model = model
        self.source = source
        _step = State(initialValue: step)
    }

    private var live: DataSource { model.source(source.id) ?? source }
    private var title: String { source.kind.title }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Connect \(title)").font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
            if let first = source.evidence.first {
                Text("Seen in this repo: \(first)").font(Theme.mono(11)).foregroundStyle(Theme.textFaint).lineLimit(2)
            }
            switch step {
            case .choose: choose
            case .signIn(let link): signIn(link)
            case .key(let names): key(names)
            }
            if let e = model.actionError {
                Text(e).font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            HStack { Spacer(); Button(live.status == .connected ? "Done" : "Cancel") { dismiss() }.keyboardShortcut(.cancelAction) }
        }
        .padding(20)
        .frame(width: 440, alignment: .leading)
        .task(id: step) { if !renderingSnapshot { await watch() } }
        .onChange(of: live.status) { _, status in if status == .connected { dismiss() } }
    }

    private var choose: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Prod watch only reads. Pick how \(title) is reached:").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            if ProdWatchModel.hasComposio(source.kind) {
                option("Composio", "Sign in once in your browser. Recommended.", primary: true) { await start(.composio) }
            }
            option("API key", "Shephrd asks for the key in a secure field on Needs you. It is never shown here.", primary: !ProdWatchModel.hasComposio(source.kind)) { await start(.secret) }
        }
    }

    private func option(_ name: String, _ note: String, primary: Bool, _ go: @escaping () async -> Void) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                Text(note).font(Theme.font(12)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            Button(name == "Composio" ? "Sign in" : "Ask for key") { Task { await go() } }
                // Aqua redesign: the primary choice is an ink capsule, the other an outlined one (it was a tinted system button).
                .buttonStyle(QuietButtonStyle(fill: primary ? Theme.ink : Theme.ink2, size: 12, horizontal: 11, vertical: 4))
                .disabled(working)
        }
        .padding(10)
        .background(Theme.ink1, in: RoundedRectangle(cornerRadius: Theme.radiusMd))
    }

    private func signIn(_ link: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Waiting for the sign-in in your browser…").font(Theme.font(13)).foregroundStyle(Theme.textStrong) }
            Text("This closes by itself once \(title) is connected.").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            if let url = URL(string: link), url.scheme == "https" {
                Button("Open the sign-in page again") { NSWorkspace.shared.open(url) }.controlSize(.small)
            }
        }
    }

    private func key(_ names: [String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Paste the key on the Needs-you card").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
            Text(names.isEmpty ? "The key is already requested. Find it under Needs you or Settings → Keys & secrets."
                 : "Asked for \(names.joined(separator: ", ")). The card has a secure paste field; the key is saved to your Keys & secrets and never shown here. \(title) connects when it is saved.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Waiting for the key…").font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
        }
    }

    private func start(_ via: ProdWatchConnectVia) async {
        working = true
        defer { working = false }
        guard let r = await model.connect(source, via: via, store) else { return }
        if r.connected { dismiss(); return }
        if let link = r.link, let url = URL(string: link), url.scheme == "https" {
            NSWorkspace.shared.open(url)
            step = .signIn(link)
        } else if via == .secret {
            step = .key((r.secretRequests ?? []).map(\.name))
        }
    }

    /// While the sheet waits (sign-in or key), read the source again every 3 s, for at most 3 minutes.
    private func watch() async {
        guard step != .choose else { return }
        for _ in 0..<60 {
            try? await Task.sleep(for: .seconds(3))
            if Task.isCancelled || live.status == .connected { return }
            await model.load(store)
        }
    }
}

/// `--render-prodwatch-connect <dir>`: the Connect sheet off screen from `ProdWatchFixtures`, one PNG per step, then exits. No server.
/// - `1-choose.png`: Composio or API key (Sentry has a toolkit). `2-choose-key-only.png`: Cloudflare, API key only.
/// - `3-waiting-sign-in.png`: the browser sign-in is open. `4-key-requested.png`: the key card is asked for.
@MainActor
enum ProdWatchConnectSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let response = ProdWatchFixtures.detectOnly()
        let sources = response.state.sources
        guard let sentry = sources.first(where: { $0.kind == .sentry }), let supabase = sources.first(where: { $0.kind == .supabase }),
              let cloudflare = sources.first(where: { $0.kind == .cloudflare }) else { exit(1) }
        let model = ProdWatchModel(response)
        draw("1-choose", model, sentry, .choose, out)
        draw("2-choose-key-only", model, cloudflare, .choose, out)
        draw("3-waiting-sign-in", model, sentry, .signIn("https://connect.composio.dev/link/lk_fixture"), out)
        draw("4-key-requested", model, supabase, .key(["SUPABASE_ACCESS_TOKEN"]), out)
        exit(0)
    }

    private static func draw(_ name: String, _ model: ProdWatchModel, _ source: DataSource, _ step: ProdWatchConnectSheet.Step, _ out: URL) {
        let view = ProdWatchConnectSheet(model: model, source: source, step: step)
            .environment(AppStore(demo: true)).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: view)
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
}
