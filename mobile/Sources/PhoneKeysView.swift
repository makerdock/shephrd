import SwiftUI

/// Settings → Keys & secrets on the phone: read-only. One allowlisted route, `GET /api/keys/phone` (docs/API.md "Keys &
/// secrets"): each key's name, what uses it, where it lives on the server, set or not and when it changed, and the
/// paired devices with when each was last seen. No value or hint ever reaches the phone, and nothing here sets, removes
/// or revokes: that is the Mac's Settings → Keys.
struct PhoneKeysView: View {
    @Environment(MobileStore.self) private var store
    @State private var status: KeysStatus?
    @State private var error: String?
    /// A fixture (`-keysFixture`) draws the page with no server.
    private let fixture: KeysStatus?

    init(fixture: KeysStatus? = nil) {
        self.fixture = fixture
        _status = State(initialValue: fixture)
    }

    var body: some View {
        List {
            if let s = status {
                let catalog = s.keys.filter { !$0.isFileKey }
                let saved = s.keys.filter(\.isFileKey)
                Section {
                    ForEach(catalog) { row($0) }
                } header: {
                    Text("Keys · \(catalog.filter { $0.set == true }.count) of \(catalog.count) set")
                }
                .listRowBackground(Theme.surface1)
                if !saved.isEmpty {
                    Section("Saved by agents") { ForEach(saved) { row($0) } }
                        .listRowBackground(Theme.surface1)
                }
                Section("Paired devices") {
                    let devices = s.devices.filter { $0.isActive() }
                    if devices.isEmpty { Text("None").foregroundStyle(Theme.text2) }
                    ForEach(devices) { d in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(d.name).foregroundStyle(Theme.text)
                            Text("\(d.isFullScope ? "Mac, full access" : "Phone") · \(d.lastSeenAt.map { "last seen \(Self.relative($0))" } ?? "not seen yet")")
                                .font(.footnote).foregroundStyle(Theme.text2)
                        }
                    }
                }
                .listRowBackground(Theme.surface1)
                Section {} footer: {
                    Text("Read-only here. Set, replace, remove and revoke keys, and revoke devices, on the Mac: Settings → Keys.")
                }
            } else if let error {
                Section {
                    Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.footnote)
                    Button("Try again") { Task { await load() } }
                }
                .listRowBackground(Theme.surface1)
            } else {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.sheet)
        .navigationTitle("Keys & secrets")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { if fixture == nil { await load() } }
    }

    private func row(_ k: KeyEntry) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(k.title).foregroundStyle(Theme.text)
                Spacer()
                Text(k.set == true ? "Set" : k.set == false ? "Not set" : "Unknown")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(k.set == true ? Palette.ok : k.set == false ? Theme.text3 : Palette.warning)
            }
            Text(k.usedBy.joined(separator: " · ")).font(.footnote).foregroundStyle(Theme.text2)
            if let l = k.location {
                Text(l.display + (k.changedAt.map { " · changed \(Self.relative($0))" } ?? ""))
                    .font(.caption).foregroundStyle(Theme.text3).lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }

    static func relative(_ ms: Double) -> String {
        RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
    }

    private func load() async {
        guard let client = store.client else { return }
        do {
            status = try await client.keys()
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }
}

#if DEBUG
/// `-keysFixture`: the read-only Keys page on made-up keys, no server, for screenshots.
enum PhoneKeysFixtures {
    static var status: KeysStatus {
        let now = Date().timeIntervalSince1970 * 1000
        func key(_ id: String, _ title: String, _ used: [String], _ set: Bool?, _ loc: KeyLocation?, ago: Double?) -> KeyEntry {
            KeyEntry(id: id, title: title, name: nil, usedBy: used, set: set, hint: nil, location: loc, sources: loc.map { [$0] } ?? [],
                     changedAt: ago.map { now - $0 * 3_600_000 }, breaks: "", actions: KeyActions(set: false, remove: false, revoke: false),
                     revokeNote: nil, note: nil)
        }
        let envFile = KeyLocation(kind: "env-file", label: "Shephrd env file", path: "~/.shephrd/.env")
        return KeysStatus(keys: [
            key("eve", "SubQ API key", ["Workspace agent (eve)"], true, envFile, ago: 5),
            key("claude-token", "Claude Code token", ["Claude", "Workspace agent"], true, KeyLocation(kind: "host-env-file", label: "Host env file", path: "~/.config/shephrd/env"), ago: 7),
            key("composio", "Composio API key", ["Composio"], false, nil, ago: nil),
            key("instabox-login", "Instabox sign-in", ["Instabox"], true, KeyLocation(kind: "cli-login", label: "Instabox CLI sign-in", path: "~/.config/instabox/credentials.json"), ago: 30),
            key("nomac", "NoMac sign-in", ["NoMac"], true, KeyLocation(kind: "cli-login", label: "NoMac CLI sign-in", path: "~/.nomac/credentials.json"), ago: 2),
        ], devices: [
            LanDevice(id: "a1", name: "iPhone", createdAt: now - 86_400_000, lastSeenAt: now - 60_000, expiresAt: now + 29 * 86_400_000, revokedAt: nil, scope: "phone"),
        ])
    }
}
#endif
