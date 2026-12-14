import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The artifact reader is a pane over the page area (`RootView`), not a sheet: it covers the page and the side chat,
/// leaves the sidebar and tab strip, and picking another page closes it.
@MainActor
final class ArtifactReaderPaneTests: XCTestCase {
    private let suite = "ArtifactReaderPaneTests"
    override func tearDown() { TestWindow.closeAll(); UserDefaults().removePersistentDomain(forName: suite) }

    private func fixture(chat: Bool) -> (AppStore, LayoutPrefs, Artifact) {
        let p = UserDefaults(suiteName: suite)!
        p.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: p)
        DemoData.load(into: store)
        store.connection = .demo
        store.showOverview = false
        store.select(tab: .workspaceAgent)
        let layout = LayoutPrefs(defaults: p)
        layout.sideChatOpen = chat
        let a = Artifact(id: "art-a1b2c3d4e5f6", workspaceId: store.selectedWorkspace?.id ?? "wA", orchestratorId: nil, ownerName: "Workspace agent",
                         title: "Plan: full-size reader", kind: .plan, format: .html, summary: nil, files: 1, bytes: 1000, version: 1,
                         createdAt: 0, updatedAt: 0, path: "/api/artifacts/art-a1b2c3d4e5f6/")
        return (store, layout, a)
    }

    private func settle(_ w: NSWindow, _ s: TimeInterval = 0.4) {
        RunLoop.main.run(until: Date().addingTimeInterval(s))
        w.contentView?.layoutSubtreeIfNeeded()
    }

    func testReaderFillsAndLeavesThePreferenceAlone() {
        let (store, layout, a) = fixture(chat: true)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1100, height: 700))
        settle(window)
        store.viewingArtifact = a
        settle(window)
        XCTAssertTrue(layout.sideChatOpen, "the preference is untouched, so the side chat is back on close")
        store.viewingArtifact = nil
        settle(window)
        XCTAssertTrue(layout.sideChatOpen)
    }

    func testPickingAnotherPageClosesTheReader() {
        let (store, layout, a) = fixture(chat: false)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1100, height: 700))
        settle(window)
        store.viewingArtifact = a
        settle(window)
        XCTAssertNotNil(store.viewingArtifact, "opening from the page does not change the route")
        store.showOverview = true
        settle(window)
        XCTAssertNil(store.viewingArtifact)
    }

    /// Renders for review: `SNAPSHOT_DIR=… swift test --filter ArtifactReaderPaneTests/testRenders`.
    func testRenders() throws {
        guard let dir = ProcessInfo.processInfo.environment["SNAPSHOT_DIR"] else { throw XCTSkip("no SNAPSHOT_DIR") }
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        for (name, chat, open, size) in [("1-page-with-side-chat", true, false, NSSize(width: 1440, height: 900)),
                                         ("2-reader-over-side-chat", true, true, NSSize(width: 1440, height: 900)),
                                         ("3-reader-small-window", false, true, NSSize(width: 820, height: 560))] {
            var (store, layout, a) = fixture(chat: chat)
            if open { a.title = "Speed plan: cut cold start from 4s to under 1s by lazy-loading the model and caching the parse of every route table at boot"; store.viewingArtifact = a }
            XCTAssertTrue(FloatingShellSnapshot.write(store: store, layout: layout, peek: false, size: size, to: out.appending(path: "\(name).png")))
        }
    }
}
