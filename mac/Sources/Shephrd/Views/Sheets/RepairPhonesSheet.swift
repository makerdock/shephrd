import AppKit
import SwiftUI

/// "Re-pair phones": a fresh phone-scope pairing link for one server, shown as a QR code. The link carries the server's
/// name and id, so a phone that already holds this server updates that entry in place (`ConnectionList.add` matches on
/// the server id) instead of adding a second one. Used from the Machines page's device rows, Settings → Phone and the
/// Move screen's "Re-pair phones on <target>". A code is single use and lasts 5 minutes, so the sheet says so and
/// offers "New code". `start` asks the server for the code; it is not called in a snapshot (`pairing` is passed in).
struct RepairPhonesSheet: View {
    var serverName: String
    var start: @MainActor () async throws -> LanPairing?
    var onClose: () -> Void = {}
    @State private var pairing: LanPairing?
    @State private var error: String?
    @State private var busy = false
    private let snapshot: Bool

    init(serverName: String, pairing: LanPairing? = nil, start: @escaping @MainActor () async throws -> LanPairing? = { nil }, onClose: @escaping () -> Void = {}) {
        self.serverName = serverName
        self.start = start
        self.onClose = onClose
        _pairing = State(initialValue: pairing)
        snapshot = pairing != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            SheetHeading(title: "Re-pair phones on \(serverName)",
                         subtitle: "Open the Shephrd app on the iPhone and scan this code (or paste the link). The phone updates its existing \(serverName) entry; nothing is added twice.")
            if let p = pairing {
                HStack(alignment: .top, spacing: 18) {
                    if let qr = QRCode.image(p.link) {
                        // A QR code is black on white in both appearances, so a camera can read it.
                        Image(nsImage: qr).interpolation(.none).resizable().frame(width: 180, height: 180)
                            .padding(8).background(Color.white, in: RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                            .accessibilityLabel("Pairing QR code")
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text(p.displayCode).font(Theme.mono(22, .semibold)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                            .contentTransition(.opacity)
                        Text("Single use. Expires in 5 minutes.").font(Theme.font(12)).foregroundStyle(Theme.text)
                        HStack(spacing: 6) {
                            Button("New code") { Task { await make() } }.disabled(busy)
                            Button("Copy link") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(p.link, forType: .string)
                            }
                        }
                        .padding(.top, 4)
                    }
                }
                .motionTransition(Motion.pageSwap)
            } else if busy {
                ProgressView().controlSize(.small).motionTransition(.opacity)
            }
            if let error { SettingsNotice(text: error) }
            if !snapshot {
                HStack { Spacer(); Button("Done") { onClose() }.buttonStyle(.settingsPrimary).keyboardShortcut(.defaultAction) }
            }
        }
        .padding(24)
        .frame(width: 480)
        // Asking for a code → the QR, a new code replacing it, an error.
        .motion(value: pairing?.code)
        .motion(Motion.quick, value: busy)
        .motion(value: error)
        .settingsSheet()
        .task { if !snapshot { await make() } }
    }

    private func make() async {
        busy = true
        defer { busy = false }
        do {
            pairing = try await start()
            error = pairing == nil ? "\(serverName) gave no pairing code. Turn on phone access there first." : nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// `--render-repair-phones <dir>`: the sheet off screen from a fixture link, to `repair-phones.png`, then exits. No server.
@MainActor
enum RepairPhonesSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let link = "shephrd-mobile://pair?url=https%3A%2F%2F100.64.0.12%3A4849&code=K7Q2M9XT4B&fp=\(String(repeating: "ab12", count: 16))&name=Core%20box&sid=4f0e7c1a-5a9b-4a55-9d3e-0c2f6f1d2b77"
        let p = LanPairing(code: "K7Q2M9XT4B", expiresAt: Date().timeIntervalSince1970 * 1000 + 300_000, link: link, scope: "phone")
        // NSHostingView + cacheDisplay, not ImageRenderer: ImageRenderer draws AppKit-backed buttons as placeholders.
        let host = NSHostingView(rootView: RepairPhonesSheet(serverName: "Core box", pairing: p)
            .environment(\.colorScheme, SnapshotLook.scheme))
        host.appearance = SnapshotLook.appearance
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = SnapshotLook.appearance
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        let file = url.appendingPathComponent("repair-phones.png")
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
        exit(0)
    }
}
