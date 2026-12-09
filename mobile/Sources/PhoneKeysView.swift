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
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let s = status {
                    summary(s.keys)
                    group("Set", Theme.done, s.keys.filter { $0.set == true && !$0.isFileKey })
                    group("Saved by agents", Theme.done, s.keys.filter(\.isFileKey))
                    group("Can't tell", Theme.needsText, s.keys.filter { $0.set == nil })
                    group("Not set", Theme.text3, s.keys.filter { $0.set == false && !$0.isFileKey })
                    devices(s.devices.filter { $0.isActive() })
                    Label("Read-only here. Set, replace, remove and revoke keys, and revoke devices, on the Mac: Settings → Keys.", systemImage: "lock")
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text2).padding(.top, 8)
                } else if let error {
                    VStack(alignment: .leading, spacing: 10) {
                        Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Theme.text).font(Theme.text(.footnote))
                        Button("Try again") { Task { await load() } }.buttonStyle(CapsuleButtonStyle(filled: true, height: 32))
                    }
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading).background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .motionTransition(Motion.item)
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 8)
            // Loaded, or the load failed: the rows fade in through `Motion`.
            .motion(value: status == nil)
            .motion(value: error)
        }
        .background(Theme.sheet)
        .navigationTitle("Keys & secrets")
        .navigationBarTitleDisplayMode(.large)
        .refreshable { await load() }
        .task { if fixture == nil { await load() } }
    }

    /// "5 of 12 set" over a meter of set / can't tell / not set.
    private func summary(_ keys: [KeyEntry]) -> some View {
        let on = keys.filter { $0.set == true }.count, unknown = keys.filter { $0.set == nil }.count, off = keys.filter { $0.set == false }.count
        // Aqua: the meter is ink for what is set; the needs colour only for what the server couldn't tell.
        let parts: [(Int, Color)] = [(on, Theme.text), (unknown, Theme.needsText), (off, Theme.surface3)]
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(on)").font(Theme.font(44, .bold)).tracking(-1).foregroundStyle(Theme.text)
                    .contentTransition(.numericText())
                Text("of \(keys.count) set").font(Theme.text(.callout)).foregroundStyle(Theme.text)
            }
            GeometryReader { g in
                let w = g.size.width - 6
                HStack(spacing: 3) {
                    ForEach(parts.indices, id: \.self) { i in
                        if parts[i].0 > 0 { Capsule().fill(parts[i].1).frame(width: max(6, w * CGFloat(parts[i].0) / CGFloat(max(keys.count, 1)))) }
                    }
                }
            }
            .frame(height: 6)
            HStack(spacing: 14) {
                Text("\(on) set").foregroundStyle(Theme.text)
                if unknown > 0 { Text("\(unknown) can't tell").foregroundStyle(Theme.needsText) }
                Text("\(off) not set").foregroundStyle(Theme.text3)
            }
            .font(Theme.text(.footnote))
        }
        .padding(.bottom, 8).frame(maxWidth: .infinity, alignment: .leading)
        .motionTransition(Motion.item)
    }

    @ViewBuilder private func group(_ title: String, _ tone: Color, _ keys: [KeyEntry]) -> some View {
        if !keys.isEmpty {
            header(title, tone, keys.count)
            VStack(spacing: 0) {
                ForEach(Array(keys.enumerated()), id: \.element.id) { i, k in
                    if i > 0 { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                    row(k)
                }
            }
            // Aqua: rows on the page under the head's ink rule, closed by a hairline; no card.
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
            .motionTransition(Motion.item)
        }
    }

    private func header(_ title: String, _ tone: Color?, _ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title).font(Theme.font(20, .bold)).tracking(-0.2).foregroundStyle(Theme.text)
                Text("\(count)").font(Theme.text(.footnote).monospacedDigit()).foregroundStyle(Theme.text3)
                if let tone { Circle().fill(tone).frame(width: 7, height: 7) }
            }
            Rectangle().fill(Theme.text).frame(height: 1.5)
        }
        .padding(.top, 16).padding(.bottom, -10)
        .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private func devices(_ devices: [LanDevice]) -> some View {
        header("Paired devices", nil, devices.count)
        VStack(spacing: 0) {
            if devices.isEmpty { Text("None").foregroundStyle(Theme.text2).padding(.vertical, 14).frame(maxWidth: .infinity, alignment: .leading) }
            ForEach(Array(devices.enumerated()), id: \.element.id) { i, d in
                if i > 0 { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(d.name).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text)
                    Text("\(d.isFullScope ? "Mac, full access" : "Phone") · \(d.lastSeenAt.map { "last seen \(Self.relative($0))" } ?? "not seen yet")")
                        .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                }
                .padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
    }

    private func row(_ k: KeyEntry) -> some View {
        HStack(alignment: k.set == false ? .center : .top, spacing: 12) {
            icon(k)
            VStack(alignment: .leading, spacing: 2) {
                Text(k.title).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text)
                // "Without it: …" only when the server says what breaks; an empty `breaks` falls back to who uses it.
                if k.set == false, !k.breaks.isEmpty {
                    Text("Without it: \(k.breaks.prefix(1).lowercased() + k.breaks.dropFirst())").font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                } else {
                    Text(k.usedBy.joined(separator: " · ")).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                }
                if k.set == true, let l = k.location {
                    Text(l.display + (k.changedAt.map { " · \(Self.relative($0))" } ?? ""))
                        .font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(2).padding(.top, 2)
                }
                if k.set == nil { Text("Couldn't ask the server's CLI").font(Theme.text(.caption)).foregroundStyle(Theme.needsText).padding(.top, 2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(k.set == true ? "Set" : k.set == false ? "Not set" : "Unknown")
                .font(Theme.text(.footnote, k.set == false ? .regular : .semibold))
                .foregroundStyle(k.set == true ? Theme.done : k.set == false ? Theme.text3 : Theme.needsText)
        }
        .padding(.horizontal, 2).padding(.vertical, k.set == false ? 11 : 13)
    }

    private func icon(_ k: KeyEntry) -> some View {
        let tone: Color = k.set == true ? Theme.done : k.set == false ? Theme.text3 : Theme.needsText
        return ZStack {
            if k.set == false {
                Circle().strokeBorder(Theme.surface3, lineWidth: 1.5)
            } else {
                Circle().fill(tone.opacity(0.16))
                Image(systemName: k.set == true ? "checkmark" : "questionmark").font(Theme.font(11, .bold)).foregroundStyle(tone)
            }
        }
        .frame(width: 24, height: 24)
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
        func key(_ id: String, _ title: String, _ used: [String], _ set: Bool?, _ loc: KeyLocation?, ago: Double?, breaks: String = "") -> KeyEntry {
            KeyEntry(id: id, title: title, name: nil, usedBy: used, set: set, hint: nil, location: loc, sources: loc.map { [$0] } ?? [],
                     changedAt: ago.map { now - $0 * 3_600_000 }, breaks: breaks, actions: KeyActions(set: false, remove: false, revoke: false),
                     revokeNote: nil, note: nil)
        }
        let envFile = KeyLocation(kind: "env-file", label: "Shephrd env file", path: "~/.shephrd/.env")
        return KeysStatus(keys: [
            key("eve", "SubQ API key", ["Workspace agent (eve)"], true, envFile, ago: 5),
            key("claude-token", "Claude Code token", ["Claude", "Workspace agent"], true, KeyLocation(kind: "host-env-file", label: "Host env file", path: "~/.config/shephrd/env"), ago: 7),
            key("composio", "Composio API key", ["Composio"], false, nil, ago: nil, breaks: "Agents can't use Gmail, Slack or Linear through Composio."),
            key("instabox-login", "Instabox sign-in", ["Instabox"], true, KeyLocation(kind: "cli-login", label: "Instabox CLI sign-in", path: "~/.config/instabox/credentials.json"), ago: 30),
            key("nomac", "NoMac sign-in", ["NoMac"], true, KeyLocation(kind: "cli-login", label: "NoMac CLI sign-in", path: "~/.nomac/credentials.json"), ago: 2),
        ], devices: [
            LanDevice(id: "a1", name: "iPhone", createdAt: now - 86_400_000, lastSeenAt: now - 60_000, expiresAt: now + 29 * 86_400_000, revokedAt: nil, scope: "phone"),
        ])
    }
}
#endif
