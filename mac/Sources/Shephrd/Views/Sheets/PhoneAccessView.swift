import AppKit
import CoreImage.CIFilterBuiltins
import SwiftUI

/// Settings → Phone: phone access over the same Wi-Fi (docs/API.md "Phone access (LAN)"). Off by default. Turning it on
/// opens the server's LAN listener; "Pair a phone" shows a QR code (scan it with the iPhone camera, which opens the
/// Shephrd app) and the same code as text; paired devices can be revoked here. Talks to `/api/lan` on the active server
/// (`store.api`). On a remote server the listener is how this Mac reaches it, so it is always on and managed on the box
/// (the server refuses `PUT /api/lan` over the listener with 403): there is no toggle, the header names the server the
/// phone will pair with, and this Mac's own full-scope device is marked and can't be revoked from here.
struct PhoneAccessView: View {
    @Environment(AppStore.self) private var store
    @State private var status: LanStatus?
    @State private var error: String?
    @State private var busy = false
    /// The active server's client.
    private var api: APIClient { store.api }
    /// Off-screen renders pass the status in (`--render-phone-access`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: LanStatus? = nil) {
        _status = State(initialValue: initial)
        snapshot = initial != nil
    }

    private let tick = Timer.publish(every: 5, on: .main, in: .common).autoconnect()

    var body: some View {
        // Plain stacks rather than a grouped Form, and no ScrollView in a snapshot: both render blank in `ImageRenderer`
        // (`--render-phone-access`).
        // Aqua redesign: a `SettingsPage` (it leaves the ScrollView out of a snapshot the same way).
        SettingsPage(status: statusLine) { content }
        .environment(\.renderingSnapshot, snapshot)
        // Each step of pairing (no code → the QR → paired), the listener coming up, a device leaving the list.
        .motion(value: status?.enabled)
        .motion(value: status?.listening)
        .motion(value: status?.pairing?.link)
        .motion(value: status?.devices.map(\.id))
        .motion(Motion.quick, value: busy)
        .motion(value: error)
        // Again on a server switch, so the sheet never shows the previous server's devices or code.
        .task(id: store.serverId) {
            guard !snapshot else { return }
            status = nil
            await load()
        }
        .onReceive(tick) { _ in if !snapshot { Task { await load() } } }
    }

    private var needsRepair: Bool { status?.devices.contains(where: { $0.isActive() && $0.needsRepair }) ?? false }

    /// "On. 2 devices paired." with the phones that have to pair again as the part that needs you.
    private var statusLine: Text {
        guard let s = status else { return SettingsStatusText.make("", "Checking phone access…") }
        let active = s.devices.filter { $0.isActive() }.count
        let paired = "\(active) device\(active == 1 ? "" : "s") paired."
        if store.isRemote { return SettingsStatusText.make("Phones pair with \(store.serverName).", paired, needs: needsRepair ? "Some have to pair again." : nil) }
        if !s.enabled { return SettingsStatusText.make("Off.", "No phone can connect.") }
        return SettingsStatusText.make("On.", paired, needs: needsRepair ? "Some have to pair again." : nil)
    }

    /// The same code from a shell on the server (`scripts/pair.ts`), for when this Mac isn't at hand: both commands, one
    /// click to copy each.
    private func shellCommands(mac: Bool) -> some View {
        SettingsRowFrame {
            VStack(alignment: .leading, spacing: 6) {
                Text(mac ? "Or, from a shell on the server" : "Or, from a shell on the server (prints a QR code to scan)")
                    .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textFaint)
                CopyField(text: PairCommand.cli(mac: mac))
                CopyField(text: PairCommand.npm(mac: mac), label: "Or, in the server's Shephrd folder")
            }
            .padding(.vertical, 2)
        }
        .motionTransition(Motion.item)
    }

    @ViewBuilder private var content: some View {
                section("Access") {
                    if store.isRemote { remoteHeader } else { toggle }
                    if let s = status, s.enabled {
                        if s.listening, let url = s.url {
                            SettingsRow(title: "Address", subtitle: s.tls ? nil : "No TLS certificate: traffic on your Wi-Fi is not encrypted.") {
                                SettingsValue(text: url, mono: true)
                            }
                            .motionTransition(Motion.item)
                        } else if let err = s.error {
                            SettingsRow(title: "Not listening", subtitle: err, tone: Theme.warning).motionTransition(Motion.item)
                        }
                    }
                }

                if let s = status, s.listening {
                    section("Pair a phone") {
                        if needsRepair {
                            SettingsNote(text: "The address or certificate changed: phones paired before it have to pair again. Make a code and scan it on each phone; it updates the \(store.serverName) entry in place.", need: true)
                                .padding(.top, 12)
                        }
                        if let p = s.pairing, p.scope != LanScope.full {
                            SettingsRowFrame {
                            HStack(alignment: .top, spacing: 18) {
                                if let qr = QRCode.image(p.link) {
                                    // A QR code is black on white in both appearances, so a camera can read it.
                                    Image(nsImage: qr).interpolation(.none).resizable().frame(width: 160, height: 160)
                                        .padding(8).background(Color.white, in: RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                                        .accessibilityLabel("Pairing QR code")
                                }
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(store.isRemote
                                         ? "Scan with your iPhone camera, or enter this code in the Shephrd app. The phone pairs with \(store.serverName)."
                                         : "Scan with your iPhone camera, or enter this code in the Shephrd app:")
                                        .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                                    Text(p.displayCode).font(Theme.mono(22, .semibold)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                                    Text("Expires \(Date(timeIntervalSince1970: p.expiresAt / 1000), style: .relative). Single use.")
                                        .font(Theme.font(12)).foregroundStyle(Theme.text)
                                    CopyField(text: p.link, label: "Or send the phone this link")
                                    HStack(spacing: 6) {
                                        Button("New code") { run { try await api.startLanPairing() } }.disabled(busy)
                                        Button("Cancel") { run { try await api.cancelLanPairing() } }.buttonStyle(.settingsGhost)
                                    }
                                    .padding(.top, 4)
                                }
                            }
                            .padding(.vertical, 6)
                            }
                            .motionTransition(Motion.item)
                        } else {
                            // One code at a time: a phone code replaces the open Mac (full-scope) one.
                            SettingsRow(title: needsRepair ? "Re-pair phones" : "Pair a phone",
                                        subtitle: s.pairing?.scope == LanScope.full ? "A code for pairing a Mac is open. Pairing a phone replaces it." : "A single-use code, as a QR to scan with the iPhone camera") {
                                // Phones that have to pair again wait on you: the aqua button. Otherwise the page's primary action.
                                if needsRepair {
                                    Button("Re-pair phones…") { run { try await api.startLanPairing() } }.buttonStyle(.settingsNeed).disabled(busy)
                                } else {
                                    Button("Pair a phone…") { run { try await api.startLanPairing() } }.buttonStyle(.settingsPrimary).disabled(busy)
                                }
                            }
                            .motionTransition(Motion.item)
                            shellCommands(mac: false)
                        }
                    }
                }

                if let s = status, s.listening {
                    // Another Mac that runs Shephrd as a client only (onboarding's "Connect to a server") pairs here.
                    section("Pair a Mac") {
                        if let p = s.pairing, p.scope == LanScope.full {
                            SettingsRowFrame {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("On the other Mac, open this link or paste it into \"Connect to a server\". It gets full access to \(store.isRemote ? store.serverName : "this server"), like this Mac.")
                                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                                CopyField(text: p.link)
                                Text("Code \(p.displayCode). Expires \(Date(timeIntervalSince1970: p.expiresAt / 1000), style: .relative). Single use.")
                                    .font(Theme.font(12)).foregroundStyle(Theme.text)
                                HStack(spacing: 6) {
                                    Button("Cancel") { run { try await api.cancelLanPairing() } }.buttonStyle(.settingsGhost)
                                }
                            }
                            .padding(.vertical, 6)
                            }
                            .motionTransition(Motion.item)
                        } else {
                            SettingsRow(title: "Pair a Mac", subtitle: "A full-access code for another Mac that connects to this server as a client") {
                                Button("Pair a Mac…") { run { try await api.startMacPairing() } }.disabled(busy)
                                    .help("A full-access code for another Mac that connects to this server as a client")
                            }
                            .motionTransition(Motion.item)
                            shellCommands(mac: true)
                        }
                    }
                }

                if let s = status, !s.devices.isEmpty {
                    SettingsSection(title: "Paired devices", detail: "\(s.devices.count)") {
                        ForEach(s.devices) { d in
                            SettingsRow(dot: !d.isActive() ? .off : d.needsRepair ? .need : .ok,
                                        title: isThisMac(d) ? "\(d.name) (this Mac)" : d.name, subtitle: deviceDetail(d),
                                        tone: d.isActive() ? Theme.textStrong : Theme.text) {
                                // Revoking this Mac's own token would cut it off from the server mid-request.
                                if d.isActive(), !isThisMac(d) {
                                    Button("Revoke…", role: .destructive) { run { try await api.revokeLanDevice(d.id) } }.buttonStyle(.settingsGhost)
                                }
                            }
                            .motionTransition(Motion.item)
                        }
                    }
                } else if status == nil, error == nil {
                    SettingsSection(title: "Paired devices") { SettingsSkeleton(rows: 2) }
                }

                if let error { SettingsNotice(text: error) }
    }

    /// This Mac's toggle for its own LAN listener.
    @ViewBuilder private var toggle: some View {
        SettingsRow(title: "Allow my phone on this Wi-Fi",
                    subtitle: "Off by default. Only phones you pair can connect, and they can only read your Workspaces and Sessions and talk to the Workspace agent.") {
            Toggle("Allow my phone on this Wi-Fi", isOn: Binding(
                get: { status?.enabled ?? false },
                set: { on in run { try await api.setLan(enabled: on) } }
            ))
            .labelsHidden()
            .toggleStyle(.settingsSwitch)
            .disabled(status == nil || busy)
        }
    }

    /// A remote server's listener: always on, managed on the box.
    @ViewBuilder private var remoteHeader: some View {
        SettingsRow(title: "Phones pair with \(store.serverName)",
                    subtitle: "Phone access is managed on \(store.serverName): its listener is how this Mac reaches it, so it stays on. Phones you pair here talk to that server and can only read its Workspaces and Sessions and talk to its Workspace agent.") {
            SettingsValue(text: store.server.hostLabel, mono: true)
        }
    }

    private func isThisMac(_ d: LanDevice) -> Bool {
        store.isRemote && d.id == store.server.deviceId
    }

    private func section<C: View>(_ title: String?, @ViewBuilder _ content: @escaping () -> C) -> some View {
        SettingsSection(title: title, content: content)
    }

    private func deviceDetail(_ d: LanDevice) -> String {
        let f = RelativeDateTimeFormatter()
        let date = { (ms: Double) in f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date()) }
        if let r = d.revokedAt { return "Revoked \(date(r))" }
        if !d.isActive() { return "Expired \(date(d.expiresAt))" }
        if d.needsRepair { return "Address changed: re-pair" }
        let seen = d.lastSeenAt.map { "last seen \(date($0))" } ?? "not seen yet"
        return "Paired \(date(d.createdAt)) · \(seen) · expires \(date(d.expiresAt))"
    }

    private func load() async {
        do {
            status = try await api.lanStatus()
            error = nil
        } catch {
            self.error = "Couldn't reach \(store.isRemote ? store.serverName : "the Shephrd server"): \(error.localizedDescription)"
        }
    }

    private func run(_ action: @escaping () async throws -> LanStatus) {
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

/// `--render-phone-access <dir>`: Settings → Phone off screen with the live `GET /api/lan` status (start a pairing first to
/// see the QR code), then exits. No window, no screen capture.
@MainActor
enum PhoneAccessSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        guard let data = try? Data(contentsOf: APIClient.defaultBaseURL.appendingPathComponent("lan")),
              let status = try? JSONDecoder().decode(LanStatus.self, from: data) else {
            print("couldn't read GET /api/lan")
            exit(1)
        }
        let r = ImageRenderer(content: PhoneAccessView(initial: status).environment(AppStore(demo: true)).background(Theme.sheet).environment(\.colorScheme, SnapshotLook.scheme))
        r.scale = 2
        let file = url.appendingPathComponent("phone-access.png")
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
        exit(0)
    }
}

enum QRCode {
    /// A crisp QR code for `text` (scaled by whole pixels so it scans).
    static func image(_ text: String, scale: CGFloat = 8) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let out = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: scale, y: scale)) else { return nil }
        let rep = NSCIImageRep(ciImage: out)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }
}
