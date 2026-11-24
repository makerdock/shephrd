import AppKit
import SwiftUI

/// Settings → Apps: outside apps (Gmail, Slack, Linear, Notion, Google Calendar…) through Composio (docs/API.md
/// "Composio"). The API key is sent to the server once and saved there (`~/.shephrd/composio.json`, 0600), never shown
/// again. "Connect" opens Composio's hosted OAuth page in the browser; the list refreshes on its own. Per Workspace, a
/// switch gives its Sessions the tools too. Anything that sends or changes something waits for your OK on a card.
struct ComposioSettingsView: View {
    @State private var status: ComposioStatus?
    @State private var keyDraft = ""
    @State private var otherApp = ""
    @State private var error: String?
    @State private var busy = false
    private let api = APIClient()
    /// Off-screen renders pass the status in (`--render-composio`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: ComposioStatus? = nil) {
        _status = State(initialValue: initial)
        snapshot = initial != nil
    }

    private let tick = Timer.publish(every: 6, on: .main, in: .common).autoconnect()

    var body: some View {
        // Plain stacks, and no ScrollView in a snapshot: both render blank in `ImageRenderer` otherwise.
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: 520)
        .frame(minHeight: 300)
        .task { if !snapshot { await load() } }
        .onReceive(tick) { _ in if !snapshot { Task { await load() } } }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            section("Composio") { keySection }

            if let s = status, s.configured {
                section("Apps") {
                    ForEach(s.apps) { app in
                        HStack {
                            Text(app.name)
                            Spacer()
                            if app.connected {
                                Label("Connected", systemImage: "checkmark.circle.fill").foregroundStyle(.green).font(.callout)
                            }
                            Button(app.connected ? "Reconnect" : "Connect \(app.name)") { connect(app.slug) }
                                .disabled(busy)
                        }
                    }
                    ForEach(s.otherConnections) { c in
                        HStack {
                            Text(c.toolkit)
                            Spacer()
                            Text(c.isActive ? "Connected" : c.status.capitalized).font(.callout)
                                .foregroundStyle(c.isActive ? .green : .secondary)
                        }
                    }
                    HStack {
                        TextField("Another app (Composio toolkit slug, e.g. hubspot)", text: $otherApp)
                            .textFieldStyle(.roundedBorder)
                            .onSubmit { connectOther() }
                        Button("Connect") { connectOther() }.disabled(busy || otherApp.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    Text("Connect opens Composio's sign-in page in your browser. Connections belong to this Mac's Shephrd (Composio user \(s.userId)).")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }

                section("Who can use them") {
                    Text("The Workspace agent always can. Sessions only in the Workspaces you turn on here.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if s.workspaces.isEmpty {
                        Text("No Workspaces open.").foregroundStyle(.secondary)
                    }
                    ForEach(s.workspaces) { w in
                        HStack {
                            Text("Sessions in \(w.name)")
                            Spacer()
                            Toggle("Sessions in \(w.name)", isOn: Binding(
                                get: { w.sessions },
                                set: { on in run { try await api.setComposioSessions(workspaceId: w.id, on: on) } }
                            ))
                            .toggleStyle(.switch)
                            .labelsHidden()
                            .disabled(busy)
                        }
                    }
                    Label("Sending an email, posting a message or changing anything in an app waits for your OK on a Needs-you card. Reads run on their own.",
                          systemImage: "hand.raised")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }

            if let err = status?.error {
                Label(err, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).font(.caption)
            }
            if let error {
                Text(error).foregroundStyle(.red).font(.caption)
            }
        }
        .padding(20)
    }

    @ViewBuilder private var keySection: some View {
        if let s = status, s.configured {
            HStack {
                Label(s.keySource == "env" ? "API key from COMPOSIO_API_KEY on the server" : "API key saved on this Mac",
                      systemImage: "key.fill")
                Spacer()
                if s.keySource != "env" {
                    Button("Remove", role: .destructive) { run { try await api.clearComposioKey() } }.disabled(busy)
                }
            }
            Text("Stored in ~/.shephrd/composio.json (readable only by you), never in a repo or a log.")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            Text("Let the Workspace agent and Sessions act in Gmail, Slack, Linear, Notion, Google Calendar and more, with Composio's managed sign-in.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                SecureField("Composio API key", text: $keyDraft)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { saveKey() }
                Button("Save") { saveKey() }.disabled(busy || keyDraft.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            Link("Get a key at platform.composio.dev → Settings → API Keys", destination: URL(string: "https://platform.composio.dev")!)
                .font(.caption)
        }
    }

    private func section<C: View>(_ title: String?, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title { Text(title).font(.headline) }
            VStack(alignment: .leading, spacing: 10) { content() }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    private func saveKey() {
        let key = keyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        run {
            let s = try await api.setComposioKey(key)
            keyDraft = ""
            return s
        }
    }

    private func connectOther() {
        let slug = otherApp.trimmingCharacters(in: .whitespaces).lowercased()
        guard !slug.isEmpty else { return }
        connect(slug)
        otherApp = ""
    }

    private func connect(_ slug: String) {
        busy = true
        Task {
            do {
                let link = try await api.composioConnect(slug)
                if let url = URL(string: link.redirectUrl), url.scheme == "https" { NSWorkspace.shared.open(url) }
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }

    private func load() async {
        do {
            status = try await api.composioStatus()
            error = nil
        } catch {
            self.error = "Couldn't reach the Shephrd server: \(error.localizedDescription)"
        }
    }

    private func run(_ action: @escaping () async throws -> ComposioStatus) {
        busy = true
        Task {
            do {
                status = try await action()
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }
}

/// `--render-composio <dir> [--demo]`: Settings → Apps off screen, from the live `GET /api/composio` (or, with `--demo`,
/// a sample with Gmail and Linear connected), then exits. No window, no screen capture.
@MainActor
enum ComposioSnapshot {
    static let demo = ComposioStatus(
        configured: true, keySource: "file", userId: "shephrd-3f9a1c2e",
        apps: [
            ComposioApp(slug: "gmail", name: "Gmail", connected: true),
            ComposioApp(slug: "googlecalendar", name: "Google Calendar", connected: false),
            ComposioApp(slug: "slack", name: "Slack", connected: false),
            ComposioApp(slug: "linear", name: "Linear", connected: true),
            ComposioApp(slug: "notion", name: "Notion", connected: false),
            ComposioApp(slug: "github", name: "GitHub", connected: false),
        ],
        connections: [
            ComposioConnection(id: "ca_1", toolkit: "gmail", status: "ACTIVE", createdAt: nil),
            ComposioConnection(id: "ca_2", toolkit: "linear", status: "ACTIVE", createdAt: nil),
        ],
        workspaces: [
            ComposioWorkspace(id: "w1", name: "shephrd", sessions: true),
            ComposioWorkspace(id: "w2", name: "capacitr-app", sessions: false),
        ],
        error: nil)

    static func renderAndExit(to dir: String, demo useDemo: Bool) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var status = demo
        if !useDemo {
            guard let data = try? Data(contentsOf: APIClient.defaultBaseURL.appendingPathComponent("composio")),
                  let live = try? JSONDecoder().decode(ComposioStatus.self, from: data) else {
                print("couldn't read GET /api/composio (try --demo)")
                exit(1)
            }
            status = live
        }
        // An off-screen window, drawn with `cacheDisplay`: unlike `ImageRenderer`, this draws the AppKit-backed controls
        // (switches, text fields) too. The window is never ordered in, so nothing shows on screen.
        let root = ComposioSettingsView(initial: status).background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: .darkAqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        let file = url.appendingPathComponent(useDemo ? "composio-settings-demo.png" : "composio-settings.png")
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
        exit(0)
    }
}
