import AppKit
import SwiftUI
import WebKit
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

    /// `SNAPSHOT_DIR=… swift test --filter ArtifactReaderPaneTests/testApprovalRenders`: the reader open over the page, then the
    /// state `ArtifactViewer`'s `onApproved` leaves (reader closed, toast up). Off-screen, so the transition is set by hand.
    func testApprovalRenders() throws {
        guard let dir = ProcessInfo.processInfo.environment["SNAPSHOT_DIR"] else { throw XCTSkip("no SNAPSHOT_DIR") }
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let (store, layout, a) = fixture(chat: false)
        let window = TestWindow.make(RootView().environment(store).environment(layout).environment(\.renderingSnapshot, true), size: NSSize(width: 1100, height: 700), styleMask: [.borderless])
        func shot(_ name: String) throws {
            settle(window, 2)
            let host = try XCTUnwrap(window.contentView)
            let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: out.appending(path: name))
        }
        settle(window)
        store.viewingArtifact = a
        try shot("1-plan-open.png")
        store.toast = "Plan approved"
        store.viewingArtifact = nil
        try shot("2-after-approve.png")
    }

    // MARK: - Renders

    private static let planId = "art-a1b2c3d4e5f6", longId = "art-b2c3d4e5f6a7"

    private func findWebView(_ v: NSView) -> WKWebView? {
        if let w = v as? WKWebView { return w }
        for s in v.subviews { if let w = findWebView(s) { return w } }
        return nil
    }

    /// `cacheDisplay` leaves a WKWebView blank (it draws out of process), so its `takeSnapshot` is drawn in on top.
    private func render(_ view: some View, dark: Bool, size: NSSize, to file: URL) throws {
        let root = view.environment(\.colorScheme, dark ? .dark : .light).environment(\.renderingSnapshot, true).frame(width: size.width, height: size.height)
        let window = TestWindow.make(root, size: size, styleMask: [.borderless])
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        settle(window, 7.0)
        let host = try XCTUnwrap(window.contentView)
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        if let web = findWebView(host) {
            var r = web.convert(web.bounds, to: host)
            if host.isFlipped { r.origin.y = host.bounds.height - r.maxY }  // the bitmap's context has its origin bottom left
            let snap = XCTestExpectation(description: "snapshot")
            var image: NSImage?
            web.takeSnapshot(with: nil) { i, _ in image = i; snap.fulfill() }
            wait(for: [snap], timeout: 10)
            if let image, let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil), let ctx = NSGraphicsContext(bitmapImageRep: rep) {
                print("web snapshot \(cg.width)x\(cg.height) into \(r) of \(host.bounds), flipped \(host.isFlipped)")
                ctx.cgContext.draw(cg, in: r)  // CGContext: origin bottom left, image upright
            } else { print("web snapshot missing: \(String(describing: image))") }
        }
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: file)
    }

    /// Renders for review, with `scripts/artifact-fixtures.py <port>` running and `SHEPHRD_URL` pointing at it:
    /// `SNAPSHOT_DIR=… swift test --filter ArtifactReaderPaneTests/testRenders`. "before" is the old sheet, redrawn by hand
    /// (a real sheet is its own window, which `cacheDisplay` cannot see): a scrim and the viewer at the sheet's old
    /// 1100×800 ideal size; "after" is the real `RootView`.
    func testRenders() throws {
        guard let dir = ProcessInfo.processInfo.environment["SNAPSHOT_DIR"],
              ProcessInfo.processInfo.environment["SHEPHRD_URL"] != nil else { throw XCTSkip("no SNAPSHOT_DIR / SHEPHRD_URL") }
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let size = NSSize(width: 1440, height: 900)
        for (name, id, title) in [("plan", Self.planId, "Plan: full-size artifact reader"),
                                  ("long", Self.longId, "Q4 retention report with an extremely long title that keeps going and going and going past the edge")] {
            for dark in [false, true] {
                let mode = dark ? "dark" : "light"
                var (store, layout, a) = fixture(chat: true)
                a.id = id; a.title = title; a.path = "/api/artifacts/\(id)/"
                // After: the real window.
                store.viewingArtifact = a
                try render(RootView().environment(store).environment(layout), dark: dark, size: size, to: out.appending(path: "\(name)-\(mode)-after.png"))
                // Before: the page with the old sheet over it.
                var (store2, layout2, _) = fixture(chat: true)
                store2.viewingArtifact = nil
                let sheet = ZStack {
                    RootView().environment(store2).environment(layout2)
                    Color.black.opacity(dark ? 0.5 : 0.28)
                    ArtifactViewer(artifact: a, api: store2.api, onClose: {})
                        .environment(store2)
                        .frame(width: 1100, height: 800)
                        .background(Theme.sheet)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .shadow(color: .black.opacity(0.35), radius: 24, y: 8)
                        .frame(maxHeight: .infinity, alignment: .top).padding(.top, 50)
                }
                try render(sheet, dark: dark, size: size, to: out.appending(path: "\(name)-\(mode)-before.png"))
            }
        }
    }
}
