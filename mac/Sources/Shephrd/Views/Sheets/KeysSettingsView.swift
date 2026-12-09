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
        SettingsPage(status: statusLine) { content }
        .environment(\.renderingSnapshot, snapshot)
        .motion(value: status == nil)
        .motion(value: status?.keys.map(\.set))
        .motion(value: editing)
        .motion(Motion.quick, value: busy)
        .motion(value: error)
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

    /// "5 of 12 set on this server." while loaded; what it is reading before that.
    private var statusLine: Text {
        let server = store.isRemote ? store.serverName : "this server"
        guard let keys = status?.keys else { return SettingsStatusText.make("", "Every key \(server) uses.") }
        return SettingsStatusText.make("\(keys.filter { $0.set == true }.count) of \(keys.count) set", "on \(server). Values are write-only.")
    }

    @ViewBuilder private var content: some View {
        if let s = status {
            summary(s.keys)
            // Set first, then the ones the server couldn't check, then what's missing: the page leads with what works.
            // Aqua redesign: the mock leads with what is missing (Not set, then Set, Saved by agents, Can't tell), since
            // a missing key is the one thing here you might have to act on.
            keyGroup("Not set", .secondary, s.keys.filter { $0.set == false && !$0.isFileKey })
            keyGroup("Set", .green, s.keys.filter { $0.set == true && !$0.isFileKey })
            keyGroup("Saved by agents", .green, s.keys.filter(\.isFileKey))
            keyGroup("Can't tell", .orange, s.keys.filter { $0.set == nil })
            let devices = s.devices.filter { $0.isActive() }
            SettingsSection(title: "Paired devices", detail: "\(devices.count)") {
                if devices.isEmpty {
                    SettingsRow(dot: .off, title: "No phone or Mac is paired", subtitle: "Pair one in Settings → Phone to see these keys from your iPhone.")
                } else {
                    ForEach(devices) { d in deviceRow(d).motionTransition(Motion.item) }
                }
            }
        } else if error == nil {
            SettingsSection(title: "Keys") { SettingsSkeleton(rows: 4) }
        }

        if let error { SettingsNotice(text: error) }
    }

    // MARK: Summary and groups

    /// "5 of 12 set" over a meter of set / can't tell / not set.
    /// Aqua redesign: the count is the page's status sentence; this is the meter and its legend under it.
    private func summary(_ keys: [KeyEntry]) -> some View {
        let on = keys.filter { $0.set == true }.count, unknown = keys.filter { $0.set == nil }.count, off = keys.filter { $0.set == false }.count
        return VStack(alignment: .leading, spacing: 10) {
            SettingsMeter(on: on, unknown: unknown, off: off)
            Text(["\(on) set", unknown > 0 ? "\(unknown) can't tell" : nil, "\(off) not set"].compactMap { $0 }.joined(separator: " · "))
                .font(Theme.font(12)).foregroundStyle(Theme.text).padding(.horizontal, 2)
        }
        .padding(.top, -12)
    }

    @ViewBuilder private func keyGroup(_ title: String, _ tone: Color, _ keys: [KeyEntry]) -> some View {
        if !keys.isEmpty {
            SettingsSection(title: title, detail: "\(keys.count)") {
                ForEach(keys) { k in row(k).motionTransition(Motion.item) }
            }
        }
    }

    // MARK: Rows

    @ViewBuilder private func row(_ k: KeyEntry) -> some View {
        SettingsRowFrame {
            HStack(alignment: .center, spacing: 14) {
                statusIcon(k)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(k.title).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
                        if let name = k.name, name != k.title {
                            Text(name).font(Theme.mono(10.5)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    if k.set == false {
                        Text("Without it: \(k.breaks.prefix(1).lowercased() + k.breaks.dropFirst())").font(Theme.font(12)).foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("Used by \(k.usedBy.joined(separator: ", "))").font(Theme.font(12)).foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if k.set == true, let d = detail(k) {
                        Text(d).font(Theme.mono(11)).foregroundStyle(Theme.textFaint).padding(.top, 2).textSelection(.enabled)
                    }
                    if let note = k.note {
                        Text(note).font(Theme.font(12)).foregroundStyle(k.set == nil ? Theme.warning : Theme.textFaint).padding(.top, 2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if editing == k.id { editor(k).motionTransition(Motion.item) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                trailing(k)
            }
        }
    }

    private func editor(_ k: KeyEntry) -> some View {
        HStack(spacing: 6) {
            SecureField(k.set == true ? "New value (replaces the current one)" : "Paste the value", text: $draft)
                .onSubmit { save(k) }
            Button("Save") { save(k) }.buttonStyle(.settingsPrimary).keyboardShortcut(.defaultAction).disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy != nil)
            Button("Cancel") { editing = nil; draft = "" }
        }
        .padding(.top, 8)
    }

    /// The right edge: a hint, Replace… and a ⋯ menu (Remove, Revoke…) on a set key; "Set…" on a missing one; a pill
    /// where the app can't do anything (a CLI that couldn't be asked, a key managed elsewhere).
    @ViewBuilder private func trailing(_ k: KeyEntry) -> some View {
        let a = k.actions
        HStack(spacing: 6) {
            if busy == k.id { ProgressView().controlSize(.small).transition(.opacity) }
            switch k.set {
            case .some(true):
                if let hint = k.hint { SettingsValue(text: hint, mono: true) }
                if a.set && editing != k.id { Button("Replace…") { editing = k.id; draft = "" } }
                if a.remove || a.revoke { moreMenu(k) }
            case .some(false):
                if a.set && editing != k.id { Button("Set…") { editing = k.id; draft = "" } }
                else if !a.set { pill("Managed elsewhere", .secondary) }
            case .none:
                pill("Can't tell", .orange)
            }
        }
        .fixedSize()
    }

    private func moreMenu(_ k: KeyEntry) -> some View {
        let a = k.actions
        return SettingsMoreMenu(label: "More for \(k.title)") {
            if a.remove {
                Button("Remove…", role: .destructive) {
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
        }
    }

    /// Aqua redesign: the kit's dot (ink when set, dashed when it can't be told, faint when not set), not a coloured glyph.
    private func statusIcon(_ k: KeyEntry) -> some View {
        SettingsDot(kind: k.set == true ? .ok : k.set == nil ? .unknown : .off)
            .accessibilityLabel(k.set == true ? "Set" : k.set == nil ? "Can't tell" : "Not set")
    }

    private func pill(_ text: String, _ color: Color) -> some View {
        SettingsTag(text: text, tone: color == .orange ? Theme.warning : Theme.text)
    }

    /// "Shephrd env file · ~/.shephrd/.env · changed 4 min ago".
    private func detail(_ k: KeyEntry) -> String? {
        var parts: [String] = []
        if let l = k.location { parts.append(l.display) }
        if let d = k.changedDate { parts.append("changed \(Self.relative(d))") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func deviceRow(_ d: LanDevice) -> some View {
        let seen = d.lastSeenAt.map { "last seen \(Self.relative(Date(timeIntervalSince1970: $0 / 1000)))" } ?? "not seen yet"
        return SettingsRow(dot: .ok, title: isThisMac(d) ? "\(d.name) (this Mac)" : d.name,
                           subtitle: "\(d.isFullScope ? "Mac, full access" : "Phone") · \(seen) · expires \(Self.relative(Date(timeIntervalSince1970: d.expiresAt / 1000)))") {
            if !isThisMac(d) {
                Button("Revoke…", role: .destructive) {
                    confirm = Confirm(kind: .device, id: d.id, title: "Revoke \(d.name)?",
                                      message: "Its token stops working now. It has to pair again (Settings → Phone) to reach \(store.serverName).")
                }
                .buttonStyle(.settingsGhost)
            }
        }
    }

    private func isThisMac(_ d: LanDevice) -> Bool { store.isRemote && d.id == store.server.deviceId }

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
                .background(Theme.sheet)
                .environment(\.colorScheme, SnapshotLook.scheme)
            // A never-shown window and `cacheDisplay`, as `ComposioSnapshot`: `ImageRenderer` can't draw AppKit buttons.
            let host = NSHostingView(rootView: view)
            host.appearance = SnapshotLook.appearance
            let size = host.fittingSize
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = SnapshotLook.appearance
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
