import AppKit
import XCTest
@testable import Shephrd

/// "Attach Screenshot" (⇧⌘2): the window capture and the queue into the side chat's composer.
@MainActor
final class ScreenshotAttachmentTests: XCTestCase {
    private let suite = "dev.shephrd.test.screenshot-attachment"

    override func tearDown() {
        UserDefaults.standard.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    private func demoStore() -> AppStore {
        let p = UserDefaults(suiteName: suite)!
        p.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: p)
        DemoData.load(into: store)
        store.connection = .demo
        return store
    }

    private func png() throws -> Data {
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 40, height: 30))
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor.red.cgColor
        return try XCTUnwrap(WindowCapture.png(of: view))
    }

    func testCaptureIsAPNGOfTheViewsSize() throws {
        let data = try png()
        XCTAssertEqual(Array(data.prefix(4)), [0x89, 0x50, 0x4E, 0x47])
        let rep = try XCTUnwrap(NSBitmapImageRep(data: data))
        XCTAssertGreaterThanOrEqual(rep.pixelsWide, 40)
        XCTAssertGreaterThanOrEqual(rep.pixelsHigh, 30)
        XCTAssertNil(WindowCapture.png(of: NSView(frame: .zero)), "a view with no size has nothing to capture")
    }

    func testNameIsInMacOSScreenshotStyle() {
        let utc = TimeZone(identifier: "UTC")!
        let date = Date(timeIntervalSince1970: 1_797_000_000)
        XCTAssertEqual(WindowCapture.name(for: date, timeZone: utc), "Shephrd Screenshot 2026-12-11 at 2.40.00 PM.png")
    }

    func testQueueAddsOnePendingImageAndOpensThePanel() throws {
        let store = demoStore()
        let ws = try XCTUnwrap(store.selectedWorkspace)
        let before = store.sideChat.openRequest
        XCTAssertTrue(store.queueSideChatImage(try png(), name: "shot.png"))
        let key = SideChatState.draftKey(store.sideChatTarget(for: ws).paneId)
        let queued = try XCTUnwrap(store.sideChat.pending[key])
        XCTAssertEqual(queued.count, 1)
        XCTAssertTrue(queued[0].isImage)
        XCTAssertEqual(queued[0].name, "shot.png")
        XCTAssertTrue(queued[0].isUploading, "it uploads like a pasted image once the box takes it")
        XCTAssertEqual(store.sideChat.openRequest, before + 1)
    }

    /// The image goes to whatever chat the panel shows (the Supervisor once it is the default), not a fixed one.
    func testQueueFollowsTheSideChatsTarget() throws {
        let store = demoStore()
        let ws = try XCTUnwrap(store.selectedWorkspace)
        store.setSideChatMount(paneId: "wA:feed.w1", workspaceId: ws.id)
        XCTAssertTrue(store.queueSideChatImage(try png(), name: "a.png"))
        XCTAssertEqual(Set(store.sideChat.pending.keys), [SideChatState.draftKey("wA:feed.w1")])
        store.setSideChatMount(paneId: "agent:wA", workspaceId: ws.id)
        XCTAssertTrue(store.queueSideChatImage(try png(), name: "b.png"))
        XCTAssertEqual(Set(store.sideChat.pending.keys), [SideChatState.draftKey("agent:wA")], "the one for the chat left is dropped")
    }

    func testQueueStopsAtTheAttachmentCap() throws {
        let store = demoStore()
        for i in 0..<AttachmentList.maxCount { XCTAssertTrue(store.queueSideChatImage(try png(), name: "\(i).png")) }
        XCTAssertFalse(store.queueSideChatImage(try png(), name: "extra.png"))
        XCTAssertEqual(store.toast, "At most \(AttachmentList.maxCount) attachments")
        XCTAssertEqual(store.sideChat.pending.values.first?.count, AttachmentList.maxCount)
    }

    func testQueuedImageCanBeRemovedBeforeSending() throws {
        let store = demoStore()
        let ws = try XCTUnwrap(store.selectedWorkspace)
        XCTAssertTrue(store.queueSideChatImage(try png(), name: "gone.png"))
        let key = SideChatState.draftKey(store.sideChatTarget(for: ws).paneId)
        var list = AttachmentList()
        let a = try XCTUnwrap(store.sideChat.pending[key]?.first)
        XCTAssertTrue(list.add(a))
        list.remove(a.id)
        XCTAssertTrue(list.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: a.file.path), "its temp file goes with it")
    }

    func testNoWorkspaceNoQueue() {
        let store = AppStore(demo: true, prefs: UserDefaults(suiteName: suite)!)
        XCTAssertFalse(store.queueSideChatImage(Data([1]), name: "x.png"))
        XCTAssertTrue(store.sideChat.pending.isEmpty)
    }
}
