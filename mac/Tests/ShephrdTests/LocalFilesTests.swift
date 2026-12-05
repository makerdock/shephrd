import XCTest
import AppKit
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
