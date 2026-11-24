import SwiftUI

/// Outside apps through Composio on the phone ("All projects" → Connected apps): which are connected, and "Connect an
/// app", a search over Composio's whole catalog whose Connect opens Composio's sign-in page in Safari. Coming back
/// refreshes the list. Disconnecting, the API key and the per-Workspace switches are on the Mac (Settings → Apps).
struct ConnectedAppsSection: View {
    let status: ComposioStatus?
    let reload: () async -> Void

    var body: some View {
        if let s = status {
            Section {
                if !s.configured {
                    Text("Not set up. Add a Composio API key on your Mac in Settings → Apps.").font(.footnote).foregroundStyle(Theme.text2)
                } else {
                    if s.connections.isEmpty {
                        Text("Nothing connected yet.").font(.footnote).foregroundStyle(Theme.text2)
                    }
                    ForEach(s.sortedConnections) { c in
                        HStack(spacing: 10) {
                            PhoneAppLogo(url: c.logo, name: c.displayName)
                            Text(c.displayName).foregroundStyle(Theme.text)
                            Spacer()
                            if c.isActive { Pill(text: "Connected", color: Theme.done, systemImage: "checkmark") }
                            else { Text(c.statusText).font(.caption).foregroundStyle(Theme.text3) }
                        }
                    }
                    NavigationLink {
                        ConnectAppView(reload: reload)
                    } label: {
                        Label("Connect an app", systemImage: "plus.circle")
                    }
                    let on = s.workspaces.filter(\.sessions).map(\.name)
                    Text(on.isEmpty ? "The Workspace agents can use them." : "The Workspace agents, and Sessions in \(on.joined(separator: ", ")).")
                        .font(.caption).foregroundStyle(Theme.text2)
                    if let err = s.error { Label(err, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(Palette.warning) }
                }
            } header: {
                Text("Connected apps")
            } footer: {
                Text("Or ask the Workspace agent: \u{201C}connect my Gmail\u{201D}. Sending anything waits for your OK on a Needs-you card.")
            }
            .listRowBackground(Theme.surface1)
        }
    }
}

/// Search Composio's catalog and connect an app: Connect opens its sign-in page in Safari.
struct ConnectAppView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    let reload: () async -> Void
    @State private var search = ""
    @State private var page: ComposioToolkitPage?
    @State private var opening: String?
    @State private var error: String?

    var body: some View {
        List {
            if let error { Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Palette.warning) }
            ForEach(page?.items ?? []) { t in
                HStack(spacing: 10) {
                    PhoneAppLogo(url: t.logo, name: t.name)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(t.name).foregroundStyle(Theme.text)
                        Text(t.authLabel).font(.caption).foregroundStyle(Theme.text3)
                    }
                    Spacer()
                    if t.isConnected {
                        Pill(text: "Connected", color: Theme.done, systemImage: "checkmark")
                    } else if t.noAuth {
                        Text("Ready").font(.caption).foregroundStyle(Theme.text3)
                    } else if opening == t.slug {
                        ProgressView()
                    } else {
                        Button("Connect") { connect(t) }.buttonStyle(.borderless)
                    }
                }
                .listRowBackground(Theme.surface1)
            }
            if let p = page {
                Text("\(p.total) apps\(search.isEmpty ? "" : " match")").font(.caption).foregroundStyle(Theme.text3).listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.sheet)
        .navigationTitle("Connect an app")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "Gmail, Slack, HubSpot, \u{201C}crm\u{201D}…")
        .task(id: search) {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await load()
        }
        // Back from Safari: show the new connection.
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await load(); await reload() } }
        }
    }

    private func load() async {
        guard let client = store.client else { return }
        let q = search.trimmingCharacters(in: .whitespaces)
        do {
            let p = try await client.composioToolkits(search: q)
            if q == search.trimmingCharacters(in: .whitespaces) { page = p }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func connect(_ t: ComposioToolkit) {
        guard let client = store.client else { return }
        opening = t.slug
        Task {
            defer { opening = nil }
            do {
                let link = try await client.composioConnect(t.slug)
                if let url = URL(string: link.redirectUrl), url.scheme == "https" { openURL(url) }
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// An app's logo from Composio (https), or its first letter.
struct PhoneAppLogo: View {
    let url: String?
    let name: String

    var body: some View {
        Group {
            if let url, let u = URL(string: url), u.scheme == "https" {
                AsyncImage(url: u) { phase in
                    if let img = phase.image { img.resizable().scaledToFit() } else { letter }
                }
            } else {
                letter
            }
        }
        .frame(width: 26, height: 26)
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private var letter: some View {
        Text(String(name.prefix(1)).uppercased())
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Theme.text2)
            .frame(width: 26, height: 26)
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 6))
    }
}
