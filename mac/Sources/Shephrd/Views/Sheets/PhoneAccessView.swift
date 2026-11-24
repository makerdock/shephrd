import AppKit
import CoreImage.CIFilterBuiltins
import SwiftUI

/// Settings → Phone: phone access over the same Wi-Fi (docs/API.md "Phone access (LAN)"). Off by default. Turning it on
/// opens the server's LAN listener; "Pair a phone" shows a QR code (scan it with the iPhone camera, which opens the
/// Shephrd app) and the same code as text; paired devices can be revoked here. Talks to `/api/lan` on localhost.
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
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(width: 520)
        .frame(minHeight: 260)
        .task { if !snapshot { await load() } }
        .onReceive(tick) { _ in if !snapshot { Task { await load() } } }
    }

    private var content: some View {
            VStack(alignment: .leading, spacing: 18) {
                section(nil) {
                    Toggle("Allow my phone on this Wi-Fi", isOn: Binding(
                        get: { status?.enabled ?? false },
                        set: { on in run { try await api.setLan(enabled: on) } }
                    ))
                    .toggleStyle(.switch)
                    .disabled(status == nil || busy)
                    Text("Off by default. Only phones you pair can connect, and they can only read your Workspaces and Sessions and talk to the Workspace agent.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let s = status, s.enabled {
                        if s.listening, let url = s.url {
                            HStack { Text("Address"); Spacer(); Text(url).font(.system(.body, design: .monospaced)).textSelection(.enabled) }
                            if !s.tls {
                                Label("No TLS certificate: traffic on your Wi-Fi is not encrypted.", systemImage: "exclamationmark.triangle")
                                    .foregroundStyle(.orange).font(.caption)
                            }
                        } else if let err = s.error {
                            Label(err, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                        }
                    }
                }

                if let s = status, s.listening {
                    section("Pair a phone") {
                        if let p = s.pairing {
                            HStack(alignment: .top, spacing: 16) {
                                if let qr = QRCode.image(p.link) {
                                    Image(nsImage: qr).interpolation(.none).resizable().frame(width: 160, height: 160)
                                }
                                VStack(alignment: .leading, spacing: 6) {
                                    Text("Scan with your iPhone camera, or enter this code in the Shephrd app:")
                                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                    Text(p.displayCode).font(.system(size: 22, weight: .semibold, design: .monospaced)).textSelection(.enabled)
                                    Text("Expires \(Date(timeIntervalSince1970: p.expiresAt / 1000), style: .relative). Single use.")
                                        .font(.caption).foregroundStyle(.secondary)
                                    HStack {
                                        Button("Copy link") {
                                            NSPasteboard.general.clearContents()
                                            NSPasteboard.general.setString(p.link, forType: .string)
                                        }
                                        Button("Cancel") { run { try await api.cancelLanPairing() } }
                                    }
                                }
                            }
                        } else {
                            Button("Pair a phone…") { run { try await api.startLanPairing() } }.disabled(busy)
                        }
                    }
                }

                if let s = status, !s.devices.isEmpty {
                    section("Paired devices") {
                        ForEach(s.devices) { d in
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(d.name)
                                    Text(deviceDetail(d)).font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if d.isActive() {
                                    Button("Revoke", role: .destructive) { run { try await api.revokeLanDevice(d.id) } }
                                }
                            }
                        }
                    }
                }

                if let error {
                    Text(error).foregroundStyle(.red).font(.caption)
                }
            }
            .padding(20)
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

    private func deviceDetail(_ d: LanDevice) -> String {
        let f = RelativeDateTimeFormatter()
        let date = { (ms: Double) in f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date()) }
        if let r = d.revokedAt { return "Revoked \(date(r))" }
        if !d.isActive() { return "Expired \(date(d.expiresAt))" }
        let seen = d.lastSeenAt.map { "last seen \(date($0))" } ?? "not seen yet"
        return "Paired \(date(d.createdAt)) · \(seen) · expires \(date(d.expiresAt))"
    }

    private func load() async {
        do {
            status = try await api.lanStatus()
            error = nil
        } catch {
            self.error = "Couldn't reach the Shephrd server: \(error.localizedDescription)"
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
        let r = ImageRenderer(content: PhoneAccessView(initial: status).environment(AppStore(demo: true)).background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark))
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
