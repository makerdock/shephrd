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
        .frame(width: SettingsMetrics.paneWidth)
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
                summary(s.keys)
                // Set first, then the ones the server couldn't check, then what's missing: the page leads with what works.
                keyGroup("Set", .green, s.keys.filter { $0.set == true && !$0.isFileKey })
                keyGroup("Saved by agents", .green, s.keys.filter(\.isFileKey))
                keyGroup("Can't tell", .orange, s.keys.filter { $0.set == nil })
                keyGroup("Not set", .secondary, s.keys.filter { $0.set == false && !$0.isFileKey })
                let devices = s.devices.filter { $0.isActive() }
                VStack(alignment: .leading, spacing: 8) {
                    groupHeader("Paired devices", nil, devices.count)
                    if devices.isEmpty {
                        HStack(spacing: 12) {
                            Image(systemName: "iphone").font(.system(size: 16)).foregroundStyle(.secondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("No phone or Mac is paired").font(.system(size: 13, weight: .semibold))
                                Text("Pair one in Settings → Phone to see these keys from your iPhone.").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.12), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
                    } else {
                        card { ForEach(Array(devices.enumerated()), id: \.element.id) { i, d in
                            if i > 0 { Divider() }
                            deviceRow(d)
                        } }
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

    // MARK: Summary and groups

    /// "5 of 12 set" over a meter of set / can't tell / not set.
    private func summary(_ keys: [KeyEntry]) -> some View {
        let on = keys.filter { $0.set == true }.count, unknown = keys.filter { $0.set == nil }.count, off = keys.filter { $0.set == false }.count
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text("\(on)").font(.system(size: 24, weight: .semibold))
                Text("of \(keys.count) set").foregroundStyle(.secondary)
            }
            GeometryReader { g in
                let gap: CGFloat = 3
                let w = g.size.width - gap * 2
                let t = CGFloat(max(keys.count, 1))
                HStack(spacing: gap) {
                    let parts = [(on, Color.green), (unknown, Color.orange), (off, Color.primary.opacity(0.12))]
                    ForEach(parts.indices, id: \.self) { i in
                        if parts[i].0 > 0 { Capsule().fill(parts[i].1).frame(width: max(6, w * CGFloat(parts[i].0) / t)) }
                    }
                }
            }
            .frame(height: 6)
            HStack(spacing: 14) {
                Text("\(on) set").foregroundStyle(.green)
                if unknown > 0 { Text("\(unknown) can't tell").foregroundStyle(.orange) }
                Text("\(off) not set").foregroundStyle(.secondary)
            }
            .font(.caption)
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.08)))
    }

    @ViewBuilder private func keyGroup(_ title: String, _ tone: Color, _ keys: [KeyEntry]) -> some View {
        if !keys.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                groupHeader(title, tone, keys.count)
                card {
                    ForEach(Array(keys.enumerated()), id: \.element.id) { i, k in
                        if i > 0 { Divider() }
                        row(k)
                    }
                }
            }
        }
    }

    private func groupHeader(_ title: String, _ tone: Color?, _ count: Int) -> some View {
        HStack(spacing: 8) {
            if let tone { Circle().fill(tone).frame(width: 7, height: 7) }
            Text(title).font(.system(size: 13, weight: .semibold))
            Text("\(count)").font(.system(size: 13)).foregroundStyle(.secondary)
        }
    }

    private func card<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.08)))
    }

    // MARK: Rows

    @ViewBuilder private func row(_ k: KeyEntry) -> some View {
        HStack(alignment: k.set == false ? .center : .top, spacing: 12) {
            statusIcon(k)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(k.title).font(.system(size: 13.5, weight: .semibold))
                    if let name = k.name, name != k.title {
                        Text(name).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.tertiary)
                    }
                }
                if k.set == false {
                    Text("Without it: \(k.breaks.prefix(1).lowercased() + k.breaks.dropFirst())").font(.system(size: 12)).foregroundStyle(.secondary)
                } else {
                    Text("Used by \(k.usedBy.joined(separator: ", "))").font(.system(size: 12)).foregroundStyle(.secondary)
                }
                if k.set == true, let d = detail(k) {
                    Text(d).font(.system(size: 11, design: .monospaced)).foregroundStyle(.tertiary).padding(.top, 3)
                }
                if let note = k.note {
                    Text(note).font(.caption).foregroundStyle(k.set == nil ? Color.orange.opacity(0.85) : Color.secondary.opacity(0.8)).padding(.top, 3)
                }
                if editing == k.id { editor(k) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing(k)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 14).padding(.vertical, k.set == false ? 10 : 13)
    }

    private func editor(_ k: KeyEntry) -> some View {
        HStack(spacing: 8) {
            SecureField(k.set == true ? "New value (replaces the current one)" : "Paste the value", text: $draft)
                .textFieldStyle(.roundedBorder)
                .onSubmit { save(k) }
            Button("Save") { save(k) }.keyboardShortcut(.defaultAction).disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy != nil)
            Button("Cancel") { editing = nil; draft = "" }
        }
        .controlSize(.small)
        .padding(.top, 8)
    }

    /// The right edge: a hint, Replace… and a ⋯ menu (Remove, Revoke…) on a set key; "Set…" on a missing one; a pill
    /// where the app can't do anything (a CLI that couldn't be asked, a key managed elsewhere).
    @ViewBuilder private func trailing(_ k: KeyEntry) -> some View {
        let a = k.actions
        HStack(spacing: 8) {
            if busy == k.id { ProgressView().controlSize(.small) }
            switch k.set {
            case .some(true):
                if let hint = k.hint {
                    Text(hint).font(.system(size: 11, weight: .medium, design: .monospaced)).foregroundStyle(.green)
                        .padding(.horizontal, 8).padding(.vertical, 3).background(Color.green.opacity(0.12), in: Capsule())
                }
                if a.set && editing != k.id { Button("Replace…") { editing = k.id; draft = "" }.controlSize(.small) }
                if a.remove || a.revoke { moreMenu(k) }
            case .some(false):
                if a.set && editing != k.id { Button("Set…") { editing = k.id; draft = "" }.buttonStyle(.borderedProminent).controlSize(.small) }
                else if !a.set { pill("Managed elsewhere", .secondary) }
            case .none:
                pill("Can't tell", .orange)
            }
        }
    }

    private func moreMenu(_ k: KeyEntry) -> some View {
        let a = k.actions
        return Menu {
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
        } label: {
            Image(systemName: "ellipsis")
        }
        .menuStyle(.button).menuIndicator(.hidden).controlSize(.small).fixedSize()
    }

    private func statusIcon(_ k: KeyEntry) -> some View {
        let (tone, glyph): (Color, String?) = switch k.set {
        case .some(true): (.green, "checkmark")
        case .none: (.orange, "questionmark")
        case .some(false): (Color.primary.opacity(0.18), nil)
        }
        return ZStack {
            if let glyph {
                Circle().fill(tone.opacity(0.16))
                Image(systemName: glyph).font(.system(size: 10, weight: .bold)).foregroundStyle(tone)
            } else {
                Circle().strokeBorder(tone, lineWidth: 1.5)
            }
        }
        .frame(width: 22, height: 22)
        .padding(.top, k.set == false ? 0 : 1)
    }

    private func pill(_ text: String, _ color: Color) -> some View {
        Text(text).font(.system(size: 11.5, weight: .medium)).foregroundStyle(color)
            .padding(.horizontal, 9).padding(.vertical, 3).background(color.opacity(0.14), in: Capsule())
    }

    /// "Shephrd env file · ~/.shephrd/.env · changed 4 min ago".
    private func detail(_ k: KeyEntry) -> String? {
        var parts: [String] = []
        if let l = k.location { parts.append(l.display) }
        if let d = k.changedDate { parts.append("changed \(Self.relative(d))") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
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
        .padding(.horizontal, 14).padding(.vertical, 12)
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
