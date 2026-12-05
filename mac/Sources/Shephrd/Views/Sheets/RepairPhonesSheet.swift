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
        VStack(alignment: .leading, spacing: 14) {
            Text("Re-pair phones on \(serverName)").font(.headline)
            Text("Open the Shephrd app on the iPhone and scan this code (or paste the link). The phone updates its existing \(serverName) entry; nothing is added twice.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let p = pairing {
                HStack(alignment: .top, spacing: 16) {
                    if let qr = QRCode.image(p.link) {
                        Image(nsImage: qr).interpolation(.none).resizable().frame(width: 180, height: 180)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text(p.displayCode).font(.system(size: 22, weight: .semibold, design: .monospaced)).textSelection(.enabled)
                        Text("Single use. Expires in 5 minutes.").font(.caption).foregroundStyle(.secondary)
                        HStack {
                            Button("New code") { Task { await make() } }.disabled(busy)
                            Button("Copy link") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(p.link, forType: .string)
                            }
                        }
                    }
                }
            } else if busy {
                ProgressView().controlSize(.small)
            }
            if let error { Label(error, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange) }
            if !snapshot {
                HStack { Spacer(); Button("Done") { onClose() }.keyboardShortcut(.defaultAction) }
            }
        }
        .padding(18)
        .frame(width: 460)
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
            .background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark))
        host.appearance = NSAppearance(named: .darkAqua)
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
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
