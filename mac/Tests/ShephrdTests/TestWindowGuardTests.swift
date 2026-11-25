import AppKit
import CoreGraphics
import SwiftUI
import XCTest

/// `swift test` must never put a window on the user's screen (an empty frame popped up while a Session ran the suite).
/// These keep it that way: tests get windows only from `TestWindow`, and a `TestWindow` really is off every display.
@MainActor
final class TestWindowGuardTests: XCTestCase {
    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    /// Calls that create a window or bring one (or the app) to the front. Only TestWindow.swift may use them.
    private static let forbidden = [
        "NSWindow(", "NSPanel(", "NSWindowController(", "orderFront", "makeKeyAndOrderFront", "NSApp.activate",
        "NSApplication.shared.activate", "activateIgnoringOtherApps", "activate(options", "setActivationPolicy(.regular", "NSApp.run(", ".openWindow",
    ]

    func testNoTestMakesOrShowsItsOwnWindow() throws {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" && !["TestWindow.swift", "TestWindowGuardTests.swift"].contains($0.lastPathComponent) }
        XCTAssertFalse(files.isEmpty)
        var hits: [String] = []
        for file in files {
            let lines = try String(contentsOf: file, encoding: .utf8).components(separatedBy: .newlines)
            for (i, line) in lines.enumerated() where !line.trimmingCharacters(in: .whitespaces).hasPrefix("//") {
                for call in Self.forbidden where line.contains(call) {
                    hits.append("\(file.lastPathComponent):\(i + 1) uses \(call)")
                }
            }
        }
        XCTAssertEqual(hits, [], "tests must get windows from TestWindow.make (off screen, transparent), never make or order them in themselves")
    }

    /// The window server's own view (what the user would see), not just the frame AppKit reports.
    func testTestWindowIsOffEveryDisplayAndTransparent() throws {
        let w = TestWindow.make(Text("hidden").frame(width: 900, height: 700), size: NSSize(width: 900, height: 700), key: true)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertTrue(w.isVisible, "the window is ordered in, so focus and events work")
        XCTAssertEqual(w.alphaValue, 0)
        XCTAssertTrue(w.ignoresMouseEvents)
        XCTAssertFalse(NSApp.isActive, "making a test window must not activate the test runner")
        XCTAssertNotEqual(NSApp.activationPolicy(), .regular)
        for screen in NSScreen.screens { XCTAssertFalse(screen.frame.intersects(w.frame), "\(w.frame) is on \(screen.frame)") }

        let info = try XCTUnwrap((CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(w.windowNumber)) as? [[String: Any]])?.first)
        let b = try XCTUnwrap(info[kCGWindowBounds as String] as? [String: CGFloat])
        let bounds = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var n: UInt32 = 0
        CGGetActiveDisplayList(16, &ids, &n)
        for id in ids.prefix(Int(n)) { XCTAssertFalse(CGDisplayBounds(id).intersects(bounds), "window server places it at \(bounds)") }

        TestWindow.closeAll()
        XCTAssertFalse(w.isVisible, "closeAll orders every test window out")
    }
}
