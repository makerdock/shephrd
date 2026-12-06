import XCTest
import AppKit
import UniformTypeIdentifiers
@testable import Shephrd

/// Local files named in the composer's text (LocalFiles.swift): what counts as one, and what uploads for it.
final class LocalFilesTests: XCTestCase {
    private let shot = "/Users/me/Library/Application Support/CleanShot/media/media_JhBO8a2z3F/CleanShot 2026-12-05 at 10.21.31@2x.png"

    /// The bug's own message: a CleanShot path, spaces and all, is one file.
    func testACleanShotPathIsOneFile() {
        let text = "I don't think I can send you images if the server is running remotely \(shot)"
        XCTAssertEqual(LocalFiles.find(in: text) { $0 == self.shot }, [.init(raw: shot, path: shot)])
    }

    func testOnlyFilesThatExistAndEachOnce() {
        let files: Set<String> = ["/Users/me/a.png", "/Users/me/notes.md", NSHomeDirectory() + "/b.txt"]
        let text = "see /Users/me/a.png, /Users/me/notes.md and ~/b.txt (also /Users/me/a.png). Not /Users/me/gone.png or /etc/hosts."
        XCTAssertEqual(LocalFiles.find(in: text) { files.contains($0) }.map(\.raw), ["/Users/me/a.png", "/Users/me/notes.md", "~/b.txt"])
        XCTAssertEqual(LocalFiles.find(in: text) { files.contains($0) }.last?.path, NSHomeDirectory() + "/b.txt")
    }

    /// The server's own copies are never sent back (with the server on this Mac they exist here too).
    func testTheServersUploadsAreLeftAlone() {
        let p = "/Users/me/.shephrd/uploads/w1/0123456789abcdef.png"
        XCTAssertEqual(LocalFiles.find(in: "look \(p)") { _ in true }, [])
    }

    func testURLsAndWordsAreNotPaths() {
        XCTAssertEqual(LocalFiles.find(in: "https://example.com/a.png and a/b.png and and/or") { _ in true }, [])
    }

    private func found(_ text: String, files: Set<String>) -> [LocalFiles.Found] { LocalFiles.find(in: text) { files.contains($0) } }

    /// macOS's own screenshot name: dots inside the time, and U+202F before PM. The old pattern stopped at `5.30.12`.
    func testAMacOSScreenshotNameWithNarrowSpaceIsOneFile() {
        let p = "/Users/me/Desktop/Screenshot 2026-12-05 at 5.30.12\u{202F}PM.png"
        XCTAssertEqual(found("look at \(p) please", files: [p]), [.init(raw: p, path: p)])
        XCTAssertEqual(found(p, files: [p]).map(\.path), [p])
    }

    /// A paste through an app that turns U+202F into a plain space still finds the file.
    func testAPlainSpaceBeforePMFindsTheNarrowSpaceFile() {
        let real = "/Users/me/Desktop/Screenshot 2026-12-05 at 5.30.12\u{202F}PM.png", typed = real.replacingOccurrences(of: "\u{202F}", with: " ")
        XCTAssertEqual(found("see \(typed)", files: [real]), [.init(raw: typed, path: real)])
    }

    func testACleanShotNameWithATimeBeforeAMIsOneFile() {
        let p = "/Users/me/Library/Application Support/CleanShot/media/media_x/CleanShot 2026-12-05 at 10.21.31 AM@2x.png"
        XCTAssertEqual(found("x \(p)", files: [p]).map(\.path), [p])
    }

    func testQuotedPathsWithSpacesAndApostrophes() {
        let a = "/Users/me/My Shots/a b.png", b = "/Users/me/Utkarsh's Mac/shot.png"
        XCTAssertEqual(found("\"\(a)\" and '\(a)'", files: [a]).map(\.raw), [a])
        XCTAssertEqual(found("'\(b)'", files: [b]).map(\.raw), [b])
        XCTAssertEqual(found("(\(a))", files: [a]).map(\.raw), [a])
    }

    /// Terminal's drag: spaces (and the narrow space) escaped with a backslash.
    func testBackslashEscapedSpaces() {
        let p = "/Users/me/Library/Application Support/CleanShot/a b@2x.png"
        let typed = "/Users/me/Library/Application\\ Support/CleanShot/a\\ b@2x.png"
        XCTAssertEqual(found("\(typed) ", files: [p]), [.init(raw: typed, path: p)])
        let shot = "/Users/me/Screenshot 2026-12-05 at 5.30.12\u{202F}PM.png"
        let escaped = "/Users/me/Screenshot\\ 2026-12-05\\ at\\ 5.30.12\\\u{202F}PM.png"
        XCTAssertEqual(found(escaped, files: [shot]).map(\.path), [shot])
    }

    func testFileURLs() {
        let p = "/Users/me/Library/Application Support/CleanShot/a b.png"
        let url = "file:///Users/me/Library/Application%20Support/CleanShot/a%20b.png"
        XCTAssertEqual(found("drop \(url)", files: [p]), [.init(raw: url, path: p)])
        XCTAssertEqual(found("file://localhost/Users/me/a%20b.png", files: ["/Users/me/a b.png"]).map(\.path), ["/Users/me/a b.png"])
    }

    func testTildePathsWithSpaces() {
        let p = NSHomeDirectory() + "/Pictures/my shot.jpeg"
        XCTAssertEqual(found("~/Pictures/my shot.jpeg", files: [p]), [.init(raw: "~/Pictures/my shot.jpeg", path: p)])
    }

    func testSeveralPathsInOneMessage() {
        let a = "/Users/me/Library/Application Support/CleanShot/one 1.2.png", b = "/Users/me/Screenshot at 5.30.12\u{202F}PM.png", c = NSHomeDirectory() + "/c d.png"
        let text = "compare \(a), then \(b)\nand \"\(a)\" plus ~/c d.png. Done"
        XCTAssertEqual(found(text, files: [a, b, c]).map(\.path), [a, b, c])
        XCTAssertEqual(found("\(a) \(a)", files: [a]).count, 1)
    }

    func testAMissingFileStaysAsText() {
        XCTAssertEqual(found("/Users/me/gone 1.2.png", files: []), [])
    }

    func testReplacingAndRemoving() {
        XCTAssertEqual(LocalFiles.replacing("/x/a b.png", with: "/srv/1.png", in: "look /x/a b.png ok"), "look /srv/1.png ok")
        XCTAssertNil(LocalFiles.replacing("/x/a.png", with: "/srv/1.png", in: "you deleted it"))
        XCTAssertEqual(LocalFiles.removing("/x/a.png", from: "look /x/a.png ok"), "look ok")
    }

    func testWhatUploads() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 2, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        let png = dir.appendingPathComponent("shot.png"), log = dir.appendingPathComponent("build.log"), bin = dir.appendingPathComponent("a.zip")
        try rep.representation(using: .png, properties: [:])!.write(to: png)
        try Data("error: oops\n".utf8).write(to: log)
        try Data([0xff, 0xfe, 0x00, 0x9f]).write(to: bin)
        XCTAssertEqual(try LocalFiles.payload(png.path).get().1, "image/png")
        XCTAssertEqual(try LocalFiles.payload(log.path).get().1, "text/plain")
        XCTAssertEqual(LocalFiles.payload(bin.path).failure, .notImageOrText)
        XCTAssertEqual(LocalFiles.payload(dir.appendingPathComponent("nope").path).failure, .unreadable)
        XCTAssertTrue(LocalFiles.isRegularFile(png.path))
        XCTAssertFalse(LocalFiles.isRegularFile(dir.path), "a folder")
    }
}

private extension Result {
    var failure: Failure? { if case .failure(let f) = self { return f } else { return nil } }
}

/// How an image reaches the composer other than as text: dropped files, promised files (the corner thumbnail, CleanShot's
/// overlay), and the pasteboard (DroppedImages in Store/Uploads.swift).
final class DroppedImagesTests: XCTestCase {
    private func pngData() throws -> Data {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 2, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        return try XCTUnwrap(rep.representation(using: .png, properties: [:]))
    }

    private func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    func testADroppedFileWithSpacesAndNarrowSpaceUploads() async throws {
        let url = try tempDir().appendingPathComponent("Screenshot 2026-12-05 at 5.30.12\u{202F}PM.png")
        try pngData().write(to: url)
        let provider = NSItemProvider(object: url as NSURL)
        let got = await DroppedImages.load(provider)
        XCTAssertEqual(got?.1, "image/png")
    }

    /// The corner thumbnail: no file yet, the provider writes one when asked.
    func testAPromisedFileUploads() async throws {
        let data = try pngData()
        let provider = NSItemProvider()
        provider.registerFileRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { done in
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("promise \(UUID().uuidString).png")
            try? data.write(to: url)
            done(url, false, nil)
            return nil
        }
        let got = await DroppedImages.load(provider)
        XCTAssertEqual(got?.1, "image/png")
    }

    func testAPromisedFileOfAnyImageTypeComesAsPNG() async throws {
        let tiff = try XCTUnwrap(NSBitmapImageRep(data: pngData())?.representation(using: .tiff, properties: [:]))
        let provider = NSItemProvider()
        provider.registerFileRepresentation(forTypeIdentifier: UTType.tiff.identifier, visibility: .all) { done in
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("p \(UUID().uuidString).tiff")
            try? tiff.write(to: url)
            done(url, false, nil)
            return nil
        }
        let got = await DroppedImages.load(provider)
        XCTAssertEqual(got?.1, "image/png")
    }

    func testTheDropAcceptsFilePromises() {
        XCTAssertTrue(DroppedImages.types.contains(.fileURL))
        XCTAssertFalse(DroppedImages.promiseTypes.isEmpty)
        XCTAssertTrue(DroppedImages.types.contains(where: { $0.identifier == "com.apple.pasteboard.promised-file-url" }))
    }

    func testANonImageDropIsNotTaken() async {
        let provider = NSItemProvider(object: "just words" as NSString)
        let got = await DroppedImages.load(provider)
        XCTAssertNil(got)
    }

    func testAPastedFileURLAndPastedImageDataBothUpload() throws {
        let url = try tempDir().appendingPathComponent("CleanShot 2026-12-05 at 10.21.31@2x.png")
        try pngData().write(to: url)
        let pb = NSPasteboard(name: NSPasteboard.Name("shephrd-test-\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        pb.clearContents()
        pb.writeObjects([url as NSURL])
        XCTAssertEqual(DroppedImages.onPasteboard(pb).map(\.1), ["image/png"])
        pb.clearContents()
        pb.setData(try pngData(), forType: .png)
        XCTAssertEqual(DroppedImages.onPasteboard(pb).map(\.1), ["image/png"])
    }
}
