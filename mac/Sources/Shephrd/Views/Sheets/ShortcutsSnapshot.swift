import AppKit
import SwiftUI

/// `--render-shortcuts <dir>`: off screen with `ImageRenderer`, then exits.
/// - `shortcuts-help.png`: Help ▸ Keyboard Shortcuts (`ShortcutsHelpSheet`).
/// - `screenshot-attachment.png`: the side chat composer's attachment strip holding an "Attach Screenshot" image (a capture
///   of a drawn view through `WindowCapture`, queued through `AppStore.queueSideChatImage`), with its remove button.
@MainActor
enum ShortcutsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var ok = write(ShortcutsHelpSheet().background(Theme.surface), size: CGSize(width: 440, height: 1040),
                       to: url.appendingPathComponent("shortcuts-help.png"))
        ok = write(attachment(), size: CGSize(width: 380, height: 120), to: url.appendingPathComponent("screenshot-attachment.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func attachment() -> some View {
        let prefs = UserDefaults(suiteName: "dev.shephrd.snapshot.shortcuts") ?? .standard
        prefs.removePersistentDomain(forName: "dev.shephrd.snapshot.shortcuts")
        let store = AppStore(demo: true, prefs: prefs)
        DemoData.load(into: store)
        store.connection = .demo
        // What the shortcut does: capture a view, queue it for the mounted chat's side composer, take it as pending.
        let page = ZStack {
            LinearGradient(colors: [Theme.surface, Theme.line], startPoint: .topLeading, endPoint: .bottomTrailing)
            Text("Shephrd").font(Theme.font(28, .semibold)).foregroundStyle(Theme.textStrong)
        }.frame(width: 480, height: 300)
        let host = NSHostingView(rootView: page)
        host.frame = NSRect(x: 0, y: 0, width: 480, height: 300)
        host.layoutSubtreeIfNeeded()
        var items: [ComposerAttachment] = []
        if let data = WindowCapture.png(of: host), store.queueSideChatImage(data, name: WindowCapture.name(for: Date())),
           let key = store.sideChat.pending.keys.first, var queued = store.sideChat.pending[key]?.first {
            queued.phase = .ready("/x")
            items = [queued]
        }
        for a in items { _ = AttachmentThumb.thumbnail(a.file) }
        return AttachmentStrip(items: items, onRemove: { _ in }, onRetry: { _ in }, onPreview: { _ in })
            .padding(.horizontal, 14).padding(.vertical, 12)
            .background(Theme.surface)
    }

    private static func write<V: View>(_ view: V, size: CGSize, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .frame(width: size.width, height: size.height)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, FloatingShellSnapshot.light ? .light : .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(size)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
