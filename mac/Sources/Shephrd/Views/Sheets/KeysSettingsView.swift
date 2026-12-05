import AppKit
import SwiftUI

/// Settings → Keys & secrets (docs/API.md "Keys & secrets"): every credential the window's server reads, one row each,
/// from the server's secrets registry (`GET /keys`): what it is, what uses it, where it lives, set or not, `…abcd` at
/// most, and when it last changed. Set / Replace sends a value once (`PUT /keys/:id`) and never shows it again; Remove
/// deletes it on the server (`DELETE /keys/:id`); Revoke goes to the provider (`POST /keys/:id/revoke`). Both ask first
/// and say what breaks. Paired devices are listed with Revoke through the same route as Settings → Phone.
struct KeysSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var status: KeysStatus?
    @State private var error: String?
    @State private var busy: String?
    /// The row whose value field is open.
    @State private var editing: String?
    @State private var draft = ""
    @State private var confirm: Confirm?
    private var api: APIClient { store.api }
    /// Off-screen renders pass the status in (`--render-keys`), since `.task` doesn't run there.
    private let snapshot: Bool

    struct Confirm: Identifiable {
        enum Kind { case remove, revoke, device }
        var kind: Kind
        var id: String
        var title: String
        var message: String
    }

    init(initial: KeysStatus? = nil, editing: String? = nil) {
        _status = State(initialValue: initial)
        _editing = State(initialValue: editing)
        snapshot = initial != nil
    }

    var body: some View {
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: 640)
        .frame(minHeight: 420, alignment: .top)
        .task(id: store.serverId) {
            guard !snapshot else { return }
            status = nil
            await load()
        }
        .alert(item: $confirm) { c in
            Alert(
                title: Text(c.title),
                message: Text(c.message),
                primaryButton: .destructive(Text(c.kind == .revoke ? "Revoke" : c.kind == .device ? "Revoke device" : "Remove")) { perform(c) },
                secondaryButton: .cancel()
            )
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Keys & secrets").font(.title3.weight(.semibold))
                Text("Every key \(store.isRemote ? store.serverName : "this server") uses. Values are write-only: they go to the server once and never come back.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }

            if let s = status {
                let catalog = s.keys.filter { !$0.isFileKey }
                let saved = s.keys.filter(\.isFileKey)
                section("Keys", count: catalog.filter { $0.set == true }.count, of: catalog.count) {
                    ForEach(Array(catalog.enumerated()), id: \.element.id) { i, k in
                        if i > 0 { Divider() }
                        row(k)
                    }
                }
                if !saved.isEmpty {
                    section("Saved by agents", count: saved.filter { $0.set == true }.count, of: saved.count) {
                        ForEach(Array(saved.enumerated()), id: \.element.id) { i, k in
                            if i > 0 { Divider() }
                            row(k)
                        }
                    }
                }
                let devices = s.devices.filter { $0.isActive() }
                section("Paired devices", count: devices.count, of: nil) {
                    if devices.isEmpty {
                        Text("No phone or Mac is paired. Pair one in Settings → Phone.").font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(Array(devices.enumerated()), id: \.element.id) { i, d in
                        if i > 0 { Divider() }
                        deviceRow(d)
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }

            if let error {
                Text(error).foregroundStyle(.red).font(.caption)
            }
        }
        .padding(20)
    }

    // MARK: Rows

    @ViewBuilder private func row(_ k: KeyEntry) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(k.title).font(.body.weight(.medium))
                        if let name = k.name, name != k.title {
                            Text(name).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                        }
                    }
                    HStack(spacing: 4) {
                        ForEach(k.usedBy, id: \.self) { u in
                            Text(u).font(.system(size: 10.5)).padding(.horizontal, 6).padding(.vertical, 1.5)
                                .background(Color.accentColor.opacity(0.13), in: Capsule())
                        }
                    }
                }
                Spacer(minLength: 8)
                stateBadge(k)
            }
            Text(detail(k)).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let note = k.note {
                Text(note).font(.caption).foregroundStyle(.tertiary).fixedSize(horizontal: false, vertical: true)
            }
            if editing == k.id {
                HStack {
                    SecureField(k.set == true ? "New value (replaces the current one)" : "Paste the value", text: $draft)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit { save(k) }
                    Button("Save") { save(k) }.keyboardShortcut(.defaultAction).disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy != nil)
                    Button("Cancel") { editing = nil; draft = "" }
                }
            }
            actions(k)
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder private func actions(_ k: KeyEntry) -> some View {
        let a = k.actions
        if (a.set && editing != k.id) || a.remove || a.revoke {
            HStack(spacing: 8) {
                if a.set && editing != k.id {
                    Button(k.set == true ? "Replace…" : "Set…") { editing = k.id; draft = "" }
                }
                if a.remove {
                    Button("Remove", role: .destructive) {
                        confirm = Confirm(kind: .remove, id: k.id, title: "Remove \(k.title) from \(store.serverName)?",
                                          message: "\(k.breaks)\n\nThe provider keeps it\(a.revoke ? ": use Revoke to cancel it there" : ""). This can't be undone here; set it again to restore it.")
                    }
                }
                if a.revoke {
                    Button("Revoke…", role: .destructive) {
                        confirm = Confirm(kind: .revoke, id: k.id, title: "Revoke \(k.title)?",
                                          message: "\(k.revokeNote ?? "Revokes it at the provider.")\n\n\(k.breaks)")
                    }
                }
                if busy == k.id { ProgressView().controlSize(.small) }
            }
            .controlSize(.small)
        }
    }

    private func stateBadge(_ k: KeyEntry) -> some View {
        let (text, color): (String, Color) = switch k.set {
        case .some(true): (k.hint.map { "Set \($0)" } ?? "Set", .green)
        case .some(false): ("Not set", .secondary)
        case .none: ("Unknown", .orange)
        }
        return Text(text)
            .font(.system(size: 11, weight: .medium, design: k.hint == nil ? .default : .monospaced))
            .foregroundStyle(color)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
    }

    private func detail(_ k: KeyEntry) -> String {
        var parts: [String] = []
        if let l = k.location { parts.append(l.display) } else if let first = k.sources.first { parts.append("Looked for in \(first.display)\(k.sources.count > 1 ? " and \(k.sources.count - 1) more" : "")") }
        if let d = k.changedDate { parts.append("changed \(Self.relative(d))") }
        return parts.joined(separator: " · ")
    }

    private func deviceRow(_ d: LanDevice) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(isThisMac(d) ? "\(d.name) (this Mac)" : d.name)
                let seen = d.lastSeenAt.map { "last seen \(Self.relative(Date(timeIntervalSince1970: $0 / 1000)))" } ?? "not seen yet"
                Text("\(d.isFullScope ? "Mac, full access" : "Phone") · \(seen) · expires \(Self.relative(Date(timeIntervalSince1970: d.expiresAt / 1000)))")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if !isThisMac(d) {
                Button("Revoke", role: .destructive) {
                    confirm = Confirm(kind: .device, id: d.id, title: "Revoke \(d.name)?",
                                      message: "Its token stops working now. It has to pair again (Settings → Phone) to reach \(store.serverName).")
                }
                .controlSize(.small)
            }
        }
    }

    private func isThisMac(_ d: LanDevice) -> Bool { store.isRemote && d.id == store.server.deviceId }

    private func section<C: View>(_ title: String, count: Int, of total: Int?, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.headline)
                Text(total.map { "\(count) of \($0) set" } ?? "\(count)").font(.caption).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 10) { content() }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    static func relative(_ d: Date) -> String {
        RelativeDateTimeFormatter().localizedString(for: d, relativeTo: Date())
    }

    // MARK: Actions

    private func load() async {
        do {
            status = try await api.keys()
            error = nil
        } catch {
            self.error = "Couldn't read the keys from \(store.isRemote ? store.serverName : "the Shephrd server"): \(error.localizedDescription)"
        }
    }

    private func save(_ k: KeyEntry) {
        let value = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        // The field is cleared before the request: the value isn't kept in the view.
        draft = ""
        editing = nil
        run(k.id) { try await api.setKey(k.id, value: value) }
    }

    private func perform(_ c: Confirm) {
        switch c.kind {
        case .remove: run(c.id) { try await api.removeKey(c.id) }
        case .revoke: run(c.id) { try await api.revokeKey(c.id) }
        case .device:
            run(c.id) {
                _ = try await api.revokeLanDevice(c.id)
                return try await api.keys()
            }
        }
    }

    private func run(_ id: String, _ action: @escaping () async throws -> KeysStatus) {
        busy = id
        Task {
            do {
                status = try await action()
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = nil
        }
    }
}

/// `--render-keys <dir> [--json <file>]`: Settings → Keys & secrets off screen, dark, from a `GET /api/keys` body saved
/// in `<file>` (else the live `GET /api/keys` of `SHEPHRD_PORT`'s server), then with the Replace field open. Drawn in a
/// never-shown window (nothing on screen).
@MainActor
enum KeysSnapshot {
    static func renderAndExit(to dir: String, json: String?) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let data = json.flatMap { try? Data(contentsOf: URL(fileURLWithPath: $0)) }
            ?? (try? Data(contentsOf: APIClient.defaultBaseURL.appendingPathComponent("keys")))
        guard let data, let status = try? JSONDecoder().decode(KeysStatus.self, from: data) else {
            print("couldn't read the keys (GET /api/keys or --json)")
            exit(1)
        }
        let editing = status.keys.first { $0.set == true && $0.actions.set }?.id
        for (name, edit) in [("keys-settings.png", nil), ("keys-settings-replace.png", editing)] as [(String, String?)] {
            let view = KeysSettingsView(initial: status, editing: edit)
                .environment(AppStore(demo: true))
                .background(Color(nsColor: .windowBackgroundColor))
                .environment(\.colorScheme, .dark)
            // A never-shown window and `cacheDisplay`, as `ComposioSnapshot`: `ImageRenderer` can't draw AppKit buttons.
            let host = NSHostingView(rootView: view)
            host.appearance = NSAppearance(named: .darkAqua)
            let size = host.fittingSize
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: .darkAqua)
            window.contentView = host
            host.frame = NSRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()
            let file = url.appendingPathComponent(name)
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
            host.cacheDisplay(in: host.bounds, to: rep)
            guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
            try? png.write(to: file)
            print(file.path)
        }
        exit(0)
    }
}
