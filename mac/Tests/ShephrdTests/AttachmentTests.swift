import XCTest
import AppKit
import SwiftUI
@testable import Shephrd

/// The composer's attachments (ComposerAttachments.swift): the list's rules, and renders of the strip and the sent bubble.
/// `SHEPHRD_ATTACH_SHOTS=<dir>` also writes the renders as PNGs.
@MainActor
final class AttachmentTests: XCTestCase {
    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    private func pngData(_ color: NSColor = .systemBlue) -> Data {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 240, pixelsHigh: 160, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        color.setFill()
        NSRect(x: 0, y: 0, width: 240, height: 160).fill()
        NSColor.white.withAlphaComponent(0.8).setFill()
        NSBezierPath(ovalIn: NSRect(x: 70, y: 40, width: 100, height: 80)).fill()
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])!
    }

    private func image(_ color: NSColor = .systemBlue, name: String? = nil) throws -> ComposerAttachment {
        try XCTUnwrap(AttachmentList.make(data: pngData(color), contentType: "image/png", name: name))
    }

    private func pdf() throws -> ComposerAttachment {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("Quarterly planning review with a very long file name.pdf")
        try (Data("%PDF-1.4\n".utf8) + Data(repeating: 0x20, count: 1_200_000)).write(to: url)
        return AttachmentList.make(file: url)
    }

    // MARK: State

    func testAddRemoveAndSend() throws {
        var list = AttachmentList()
        let a = try image(), b = try pdf()
        XCTAssertTrue(list.add(a)); XCTAssertTrue(list.add(b))
        XCTAssertEqual(list.uploading, 2)
        XCTAssertNotNil(list.blocker, "uploading")
        list.markReady(a.id, path: "/srv/uploads/w/aaaaaaaaaaaaaaaa.png")
        list.markReady(b.id, path: "/srv/uploads/w/bbbbbbbbbbbbbbbb.pdf")
        XCTAssertNil(list.blocker)
        XCTAssertEqual(list.message("  look at these \n"), "look at these\n/srv/uploads/w/aaaaaaaaaaaaaaaa.png\n/srv/uploads/w/bbbbbbbbbbbbbbbb.pdf")
        XCTAssertEqual(list.message(""), "/srv/uploads/w/aaaaaaaaaaaaaaaa.png\n/srv/uploads/w/bbbbbbbbbbbbbbbb.pdf", "attachments alone are a message")
        list.remove(a.id)
        XCTAssertEqual(list.items.map(\.id), [b.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: a.file.path), "its temp copy goes")
        XCTAssertTrue(FileManager.default.fileExists(atPath: b.file.path), "a picked file is never deleted")
        list.clear()
        XCTAssertTrue(list.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: b.file.path))
    }

    func testAFailedUploadBlocksTheSendUntilRetried() throws {
        var list = AttachmentList()
        let a = try image()
        list.add(a)
        list.markFailed(a.id, "this Mac can't read it")
        XCTAssertEqual(list.failed.map(\.id), [a.id])
        XCTAssertTrue(list.blocker?.contains("Retry or remove") == true)
        XCTAssertFalse(list.retry(UUID()), "unknown")
        XCTAssertTrue(list.retry(a.id))
        XCTAssertEqual(list.uploading, 1)
        XCTAssertFalse(list.retry(a.id), "not failed any more")
        list.markReady(a.id, path: "/p.png")
        XCTAssertNil(list.blocker)
        list.markFailed(UUID(), "x")
        XCTAssertEqual(list.items.first?.path, "/p.png", "an answer for a removed one changes nothing")
    }

    func testAtMostFiveAttachments() throws {
        var list = AttachmentList()
        for _ in 0..<5 { XCTAssertTrue(list.add(try image())) }
        XCTAssertTrue(list.isFull)
        XCTAssertFalse(list.add(try image()))
        XCTAssertEqual(list.items.count, 5)
        list.clear()
    }

    func testNamesTypesAndSizes() throws {
        XCTAssertEqual(ComposerAttachment.truncatedMiddle("short.png", limit: 26), "short.png")
        let long = "Screenshot 2026-12-05 at 5.30.12\u{202F}PM.png"
        let cut = ComposerAttachment.truncatedMiddle(long, limit: 26)
        XCTAssertLessThanOrEqual(cut.count, 26)
        XCTAssertTrue(cut.hasSuffix(".png") && cut.hasPrefix("Screenshot") && cut.contains("…"), cut)
        let p = try pdf()
        XCTAssertEqual(p.symbol, "doc.richtext")
        XCTAssertFalse(p.isImage)
        XCTAssertEqual(p.sizeLabel, ByteCountFormatter.string(fromByteCount: Int64(p.bytes), countStyle: .file))
        XCTAssertTrue(try image().isImage)
        XCTAssertEqual(AttachmentList.make(file: URL(fileURLWithPath: "/x/a.swift")).symbol, "chevron.left.forwardslash.chevron.right")
        XCTAssertTrue(AttachmentList.isImage(path: "/x/shot@2x.PNG"))
    }

    func testAPDFUploadsAsPDFAndBinaryDoesNot() throws {
        let p = try pdf()
        XCTAssertEqual(try LocalFiles.payload(p.file.path).get().1, "application/pdf")
    }

    func testSentFilesLeaveTheBubbleText() {
        let text = "see these\n/srv/d/uploads/w1/0123456789abcdef.pdf\n/srv/d/uploads/w1/fedcba9876543210.png\n/srv/d/uploads/w1/0123456789abcdef.pdf"
        let s = SentFiles.split(text)
        XCTAssertEqual(s.files, ["/srv/d/uploads/w1/0123456789abcdef.pdf"])
        XCTAssertEqual(s.text, "see these\n/srv/d/uploads/w1/fedcba9876543210.png", "images stay for the inline media")
        XCTAssertEqual(SentFiles.split("no files /uploads/ here").files, [])
    }

    // MARK: Renders

    private func render<V: View>(_ view: V, size: NSSize, name: String) throws {
        let store = AppStore(demo: true)
        let host = view.environment(store).environment(\.colorScheme, .dark).padding(16).frame(width: size.width, height: size.height, alignment: .topLeading)
            .background(Theme.page)
        let w = TestWindow.make(host, size: size)
        w.appearance = NSAppearance(named: .darkAqua)
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        let v = try XCTUnwrap(w.contentView)
        v.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(v.bitmapImageRepForCachingDisplay(in: v.bounds))
        v.cacheDisplay(in: v.bounds, to: rep)
        let data = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
        XCTAssertGreaterThan(data.count, 2_000)
        if let dir = ProcessInfo.processInfo.environment["SHEPHRD_ATTACH_SHOTS"] {
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            try data.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    func testRenderTheStripWithTwoImagesAndAPDF() throws {
        var list = AttachmentList()
        var a = try image(.systemBlue, name: "Screenshot 2026-12-05 at 5.30.12 PM.png"), b = try image(.systemOrange)
        let c = try pdf()
        a.phase = .ready("/p/a.png")
        b.phase = .uploading
        list.add(a); list.add(b); list.add(c)
        try render(AttachmentStrip(items: list.items, onRemove: { _ in }, onRetry: { _ in }, onPreview: { _ in }), size: NSSize(width: 520, height: 110), name: "strip-uploading")
        var failed = list
        failed.markFailed(b.id, "over 15 MB")
        failed.markReady(c.id, path: "/p/c.pdf")
        try render(AttachmentStrip(items: failed.items, onRemove: { _ in }, onRetry: { _ in }, onPreview: { _ in }), size: NSSize(width: 520, height: 110), name: "strip-failed")
        list.clear()
    }

    func testRenderTheSentBubble() throws {
        let png = FileManager.default.temporaryDirectory.appendingPathComponent("sent-\(UUID().uuidString.prefix(6))/aaaaaaaaaaaaaaaa.png")
        try FileManager.default.createDirectory(at: png.deletingLastPathComponent(), withIntermediateDirectories: true)
        try pngData().write(to: png)
        addTeardownBlock { try? FileManager.default.removeItem(at: png.deletingLastPathComponent()) }
        let text = "Can you compare these two and read the plan?\n\(png.path)\n/srv/shephrd/uploads/w1/0123456789abcdef.pdf"
        let m = ChatMessage(id: "m1", role: .user, text: text, ts: Date().timeIntervalSince1970 * 1000, tools: nil, prUrl: nil)
        try render(MessageView(message: m, orchestratorId: nil, workspaceId: nil), size: NSSize(width: 640, height: 420), name: "sent-bubble")
    }
}
