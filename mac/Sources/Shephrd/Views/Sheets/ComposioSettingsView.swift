import AppKit
import SwiftUI

/// Settings → Apps: any of Composio's 1,800+ apps (Gmail, Slack, Linear, Notion, Google Calendar, HubSpot…) for the
/// Workspace agent and Sessions (docs/API.md "Composio").
///
/// - The API key is sent to the server once and saved there (`~/.shephrd/composio.json`, 0600), never shown again; or it
///   comes from `COMPOSIO_API_KEY` in the server's env or `~/.shephrd/.env`.
/// - "Add an app" searches Composio's whole catalog; Connect opens Composio's hosted sign-in (OAuth, or a form for an API
///   key) in the browser, and the app shows as connected when you come back (polled every 3 s while one is pending).
/// - Connected apps can be disconnected. Per Workspace, a switch gives its Sessions the tools too.
/// - It talks to the active server (`store.api`), so a remote box's Composio is managed the same way (full-scope device).
/// - Anything that sends or changes something in an app waits for your OK on a card (server side, composio/gate.ts).
struct ComposioSettingsView: View {
    @State private var status: ComposioStatus?
    @State private var keyDraft = ""
    @State private var search = ""
    @State private var results: ComposioToolkitPage?
    @State private var searching = false
    /// Apps whose sign-in page we opened and that aren't connected yet.
    @State private var awaiting: Set<String> = []
    @State private var notice: String?
    @State private var error: String?
    @State private var busy = false
    @State private var searchTask: Task<Void, Never>?
    /// The active server's client (This Mac, or a paired remote box): Settings → Apps manages that server's Composio.
    @Environment(AppStore.self) private var store
    private var api: APIClient { store.api }
    /// Off-screen renders pass everything in (`--render-composio`), since `.task` doesn't run there.
    private let snapshot: Bool
    private let logos: [String: NSImage]

    init(initial: ComposioStatus? = nil, results: ComposioToolkitPage? = nil, search: String = "", logos: [String: NSImage] = [:]) {
        _status = State(initialValue: initial)
        _results = State(initialValue: results)
        _search = State(initialValue: search)
        snapshot = initial != nil
        self.logos = logos
    }

    private let tick = Timer.publish(every: 3, on: .main, in: .common).autoconnect()
    @State private var ticks = 0

    var body: some View {
        // Plain stacks, and no ScrollView in a snapshot (it renders blank off screen).
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: SettingsMetrics.paneWidth)
        .frame(minHeight: 320)
        .task { if !snapshot { await load(); await runSearch() } }
        .onReceive(tick) { _ in
            guard !snapshot else { return }
            ticks += 1
            // Every 3 s while a sign-in is pending, else every 9 s.
            if !awaiting.isEmpty || ticks % 3 == 0 { Task { await load() } }
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            section("Composio") { keySection }

            if let s = status, s.configured {
                section("Connected apps") { connectedSection(s) }
                section("Add an app") { searchSection }
                section("Who can use them") { accessSection(s) }
            }

            if let err = status?.error {
                Label(err, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).font(.caption)
            }
            if let error {
                Text(error).foregroundStyle(.red).font(.caption).textSelection(.enabled)
            }
        }
        .padding(20)
    }

    // MARK: Sections

    @ViewBuilder private var keySection: some View {
        if let s = status, s.configured {
            HStack {
                Label(keyLabel(s), systemImage: "key.fill")
                Spacer()
                if s.keySource == "file" {
                    Button("Remove", role: .destructive) { run { try await api.clearComposioKey() } }.disabled(busy)
                }
            }
            Text(s.keySource == "file" ? "Stored in ~/.shephrd/composio.json (readable only by you), never in a repo or a log."
                                       : "Change or remove it where it is set; the server reads it again on every request.")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            Text("Let the Workspace agent and Sessions use Gmail, Slack, Linear, Notion, Google Calendar and 1,800 more apps, with Composio's managed sign-in.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                SecureField("Composio API key (ak_…)", text: $keyDraft)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { saveKey() }
                Button("Save") { saveKey() }.disabled(busy || keyDraft.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            Text("Or put COMPOSIO_API_KEY=ak_… in \((status?.envFile.map { ($0 as NSString).abbreviatingWithTildeInPath }) ?? "~/.shephrd/.env") (no restart needed).")
                .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            Link("Get a key at dashboard.composio.dev → your project → Settings → API Keys", destination: URL(string: "https://dashboard.composio.dev")!)
                .font(.caption)
        }
    }

    @ViewBuilder private func connectedSection(_ s: ComposioStatus) -> some View {
        if let notice {
            Label(notice, systemImage: "checkmark.circle.fill").foregroundStyle(.green).font(.callout)
        }
        if s.connections.isEmpty {
            Text("Nothing connected yet. Search below and press Connect.").foregroundStyle(.secondary)
        }
        ForEach(s.sortedConnections) { c in
            HStack(spacing: 10) {
                AppLogo(url: c.logo, name: c.displayName, image: c.logo.flatMap { logos[$0] })
                VStack(alignment: .leading, spacing: 2) {
                    Text(c.displayName)
                    Text(c.statusText).font(.caption).foregroundStyle(c.isActive ? .green : .secondary)
                }
                Spacer()
                if !c.isActive {
                    Button("Open sign-in") { connect(c.toolkit, name: c.displayName) }.disabled(busy)
                }
                Button("Disconnect", role: .destructive) { disconnect(c.toolkit, name: c.displayName) }.disabled(busy)
            }
        }
    }

    @ViewBuilder private var searchSection: some View {
        HStack {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Search 1,800+ apps: Gmail, HubSpot, Jira, \"crm\"…", text: $search)
                .textFieldStyle(.roundedBorder)
                .onChange(of: search) { _, _ in scheduleSearch() }
                .onSubmit { scheduleSearch(now: true) }
            if searching { ProgressView().controlSize(.small) }
        }
        if let r = results {
            if r.items.isEmpty {
                Text("No app matches \u{201C}\(search)\u{201D}.").foregroundStyle(.secondary)
            }
            ForEach(r.items) { t in
                HStack(spacing: 10) {
                    AppLogo(url: t.logo, name: t.name, image: t.logo.flatMap { logos[$0] })
                    VStack(alignment: .leading, spacing: 2) {
                        Text(t.name)
                        Text([t.authLabel, t.description ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    if t.isConnected {
                        Label("Connected", systemImage: "checkmark.circle.fill").foregroundStyle(.green).font(.callout)
                    } else if t.noAuth {
                        Text("Ready").font(.callout).foregroundStyle(.secondary)
                    } else if awaiting.contains(t.slug) {
                        Text("Waiting for sign-in…").font(.callout).foregroundStyle(.secondary)
                    } else {
                        Button("Connect") { connect(t.slug, name: t.name) }.disabled(busy)
                    }
                }
            }
            Text("\(r.total) apps\(search.isEmpty ? " in Composio" : " match") · Connect opens Composio's sign-in page in your browser; come back here and the app shows as connected.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private func accessSection(_ s: ComposioStatus) -> some View {
        Text("The Workspace agent always can (ask it \u{201C}connect my Gmail\u{201D} in chat, too). Sessions only in the Workspaces you turn on here.")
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

    private func section<C: View>(_ title: String?, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title { Text(title).font(.headline) }
            VStack(alignment: .leading, spacing: 10) { content() }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    private func keyLabel(_ s: ComposioStatus) -> String {
        switch s.keySource {
        case "env": return "API key from COMPOSIO_API_KEY (server environment)"
        case "env-file": return "API key from \((s.envFile.map { ($0 as NSString).abbreviatingWithTildeInPath }) ?? "~/.shephrd/.env")"
        default: return "API key saved on this Mac"
        }
    }

    // MARK: Actions

    private func saveKey() {
        let key = keyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        run {
            let s = try await api.setComposioKey(key)
            keyDraft = ""
            return s
        }
        Task { await runSearch() }
    }

    private func scheduleSearch(now: Bool = false) {
        searchTask?.cancel()
        searchTask = Task {
            if !now { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled else { return }
            await runSearch()
        }
    }

    private func runSearch() async {
        guard status?.configured == true else { return }
        let q = search.trimmingCharacters(in: .whitespaces)
        searching = true
        defer { searching = false }
        do {
            let page = try await api.composioToolkits(search: q)
            // A slower, older search must not overwrite a newer one.
            if q == search.trimmingCharacters(in: .whitespaces) { results = page }
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func connect(_ slug: String, name: String) {
        busy = true
        Task {
            do {
                let link = try await api.composioConnect(slug)
                if let url = URL(string: link.redirectUrl), url.scheme == "https" { NSWorkspace.shared.open(url) }
                awaiting.insert(slug)
                notice = nil
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }

    private func disconnect(_ slug: String, name: String) {
        awaiting.remove(slug)
        run {
            let s = try await api.disconnectComposioApp(slug)
            notice = nil
            return s
        }
        Task { await runSearch() }
    }

    private func load() async {
        do {
            let s = try await api.composioStatus()
            let wasConfigured = status?.configured == true
            // A pending sign-in that went through: say so, and refresh the search results' badges.
            let done = awaiting.filter { slug in s.connections.contains { $0.toolkit == slug && $0.isActive } }
            if !done.isEmpty {
                awaiting.subtract(done)
                let names = s.connections.filter { done.contains($0.toolkit) }.map(\.displayName)
                notice = "\(names.joined(separator: ", ")) connected"
            }
            status = s
            error = nil
            if !done.isEmpty || (!wasConfigured && s.configured) { await runSearch() }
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

/// An app's logo (Composio's https image), or its first letter on a tile while it loads or when there is none.
private struct AppLogo: View {
    let url: String?
    let name: String
    /// A preloaded image (off-screen renders, where `AsyncImage` has no time to load).
    var image: NSImage?

    var body: some View {
        Group {
            if let image {
                Image(nsImage: image).resizable().scaledToFit()
            } else if let url, let u = URL(string: url), u.scheme == "https" {
                AsyncImage(url: u) { phase in
                    if let img = phase.image { img.resizable().scaledToFit() } else { monogram }
                }
            } else {
                monogram
            }
        }
        .frame(width: 24, height: 24)
        .clipShape(RoundedRectangle(cornerRadius: 5))
    }

    private var monogram: some View {
        Text(String(name.prefix(1)).uppercased())
            .font(.system(size: 12, weight: .semibold))
            .frame(width: 24, height: 24)
            .background(Color.primary.opacity(0.1), in: RoundedRectangle(cornerRadius: 5))
    }
}

/// `--render-composio <dir> [--demo] [--search <q>]`: Settings → Apps off screen, from the live `GET /api/composio` and
/// `/api/composio/toolkits` (point `SHEPHRD_PORT` at a scratch server), or with `--demo` a sample, then exits. Drawn in
/// a never-shown window with `cacheDisplay`, so switches and text fields render (`ImageRenderer` can't draw AppKit
/// controls). Logos are fetched first, since `AsyncImage` has no time to load off screen.
@MainActor
enum ComposioSnapshot {
    static let demo = ComposioStatus(
        configured: true, keySource: "file", envFile: "~/.shephrd/.env", userId: "shephrd-3f9a1c2e",
        apps: [],
        connections: [
            ComposioConnection(id: "ca_1", toolkit: "gmail", name: "Gmail", logo: nil, status: "ACTIVE", createdAt: nil),
            ComposioConnection(id: "ca_2", toolkit: "linear", name: "Linear", logo: nil, status: "INITIALIZING", createdAt: nil),
        ],
        workspaces: [
            ComposioWorkspace(id: "w1", name: "shephrd", sessions: true),
            ComposioWorkspace(id: "w2", name: "lumen-app", sessions: false),
        ],
        error: nil)

    static func renderAndExit(to dir: String, demo useDemo: Bool, search: String = "") -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var status = demo
        var results: ComposioToolkitPage?
        if !useDemo {
            let base = APIClient.defaultBaseURL
            guard let data = try? Data(contentsOf: base.appendingPathComponent("composio")),
                  let live = try? JSONDecoder().decode(ComposioStatus.self, from: data) else {
                print("couldn't read GET /api/composio (try --demo)")
                exit(1)
            }
            status = live
            var c = URLComponents(url: base.appendingPathComponent("composio/toolkits"), resolvingAgainstBaseURL: false)!
            c.queryItems = [URLQueryItem(name: "limit", value: "8")] + (search.isEmpty ? [] : [URLQueryItem(name: "search", value: search)])
            if let u = c.url, let d = try? Data(contentsOf: u) { results = try? JSONDecoder().decode(ComposioToolkitPage.self, from: d) }
        }
        var logos: [String: NSImage] = [:]
        for l in (status.connections.compactMap(\.logo) + (results?.items.compactMap(\.logo) ?? [])) {
            if let u = URL(string: l), u.scheme == "https", let d = try? Data(contentsOf: u), let img = NSImage(data: d) { logos[l] = img }
        }
        let root = ComposioSettingsView(initial: status, results: results, search: search, logos: logos)
            .environment(AppStore(demo: true))
            .background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: .darkAqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        let name = useDemo ? "composio-settings-demo" : search.isEmpty ? "composio-settings" : "composio-settings-search-\(search)"
        let file = url.appendingPathComponent("\(name).png")
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
        exit(0)
    }
}
