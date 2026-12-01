import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// Paste offloading (PasteOffload.swift): a large paste becomes a file reference instead of going into the box, in
/// exactly one composer; a small paste goes in as it always has. Uses private pasteboards and a stubbed upload, so it
/// never touches the user's clipboard or a server. With `SHEPHRD_PASTE_SHOTS=<dir>` the composer is also drawn there.
@MainActor
final class PasteOffloadTests: XCTestCase {
    private var pasteboards: [NSPasteboard] = []

    override func setUp() {
        super.setUp()
        URLProtocol.registerClass(UploadStub.self)
        UploadStub.reset()
    }

    override func tearDown() {
        TestWindow.closeAll()
        URLProtocol.unregisterClass(UploadStub.self)
        pasteboards.forEach { $0.releaseGlobally() }
        pasteboards = []
        super.tearDown()
    }

    // MARK: The rule

    func testSmallPasteStaysInline() {
        XCTAssertFalse(PasteOffload.shouldOffload(""))
        XCTAssertFalse(PasteOffload.shouldOffload("hello"))
        XCTAssertFalse(PasteOffload.shouldOffload(String(repeating: "x", count: PasteOffload.minChars - 1)))
        XCTAssertFalse(PasteOffload.shouldOffload(lines(PasteOffload.minLines - 1)))
        XCTAssertFalse(PasteOffload.shouldOffload(lines(PasteOffload.minLines - 1) + "\n"), "a trailing newline is not a line")
    }

    func testLargePasteOffloads() {
        XCTAssertTrue(PasteOffload.shouldOffload(String(repeating: "x", count: PasteOffload.minChars)))
        XCTAssertTrue(PasteOffload.shouldOffload(lines(PasteOffload.minLines)))
        XCTAssertTrue(PasteOffload.shouldOffload(lines(PasteOffload.minLines).replacingOccurrences(of: "\n", with: "\r\n")), "Windows line ends")
    }

    func testPasteKeys() {
        XCTAssertTrue(PasteOffload.isPasteKey(key("v", .command)))
        XCTAssertTrue(PasteOffload.isPasteKey(key("V", [.command, .shift])))
        XCTAssertTrue(PasteOffload.isPasteKey(key("V", [.command, .shift, .option])))
        XCTAssertTrue(PasteOffload.isPasteKey(key("v", .command, ignoring: "м")), "a Cyrillic layout")
        XCTAssertFalse(PasteOffload.isPasteKey(key("v", [])))
        XCTAssertFalse(PasteOffload.isPasteKey(key("v", [.command, .option])))
        XCTAssertFalse(PasteOffload.isPasteKey(key("v", [.command, .control])))
        XCTAssertFalse(PasteOffload.isPasteKey(key("c", .command)))
    }

    func testThePathIsOnItsOwnLineAndTheTextIsKept() {
        XCTAssertEqual(PasteOffload.adding(path: "/u/a.txt", to: ""), "/u/a.txt\n")
        XCTAssertEqual(PasteOffload.adding(path: "/u/a.txt", to: "look at this: "), "look at this: \n/u/a.txt\n")
        XCTAssertEqual(PasteOffload.adding(path: "/u/b.txt", to: "x\n/u/a.txt\n"), "x\n/u/a.txt\n/u/b.txt\n")
    }

    /// The chats draw bare image paths inline; a paste's path stays words.
    func testThePathIsNotDrawnAsMedia() {
        let segments = ChatMediaParser.segments("read this\n/Users/me/.shephrd/uploads/w1/0a1b2c3d4e5f6789.txt")
        XCTAssertFalse(segments.contains { if case .media = $0 { return true } else { return false } })
        XCTAssertFalse(segments.isEmpty)
    }

    func testATextUploadDecodes() throws {
        let json = #"{"id":"a","path":"/u/a.txt","url":"","contentType":"text/plain","bytes":9,"width":null,"height":null}"#
        let up = try JSONDecoder().decode(UploadedImage.self, from: Data(json.utf8))
        XCTAssertEqual(up.contentType, "text/plain")
        XCTAssertNil(up.width)
    }

    // MARK: Which composer takes it

    func testALargePasteNeverReachesTheField() throws {
        let c = try compose()
        XCTAssertNil(c.catcher.handle(key("v", .command, in: c.window)), "swallowed")
        wait { c.store.toast != nil || c.string.contains("stub-1.txt") }
        XCTAssertEqual(c.string, "/uploads/wA/stub-1.txt\n")
        XCTAssertEqual(UploadStub.contentTypes, ["text/plain"])
        shot(c, "after-large-paste")
    }

    func testShiftCommandVToo() throws {
        let c = try compose()
        XCTAssertNil(c.catcher.handle(key("V", [.command, .shift], in: c.window)))
        wait { c.string.contains("stub-1.txt") }
    }

    func testSmallPastePassesThrough() throws {
        let c = try compose(clipboard: "small")
        XCTAssertNotNil(c.catcher.handle(key("v", .command, in: c.window)))
        wait(0.2)
        XCTAssertEqual(UploadStub.contentTypes, [])
    }

    func testHoldingTheKeyPastesOnce() throws {
        let c = try compose()
        XCTAssertNil(c.catcher.handle(key("v", .command, in: c.window)))
        XCTAssertNil(c.catcher.handle(key("v", .command, in: c.window, isRepeat: true)))
        wait { c.string.contains("stub-1.txt") }
        XCTAssertEqual(UploadStub.contentTypes.count, 1)
    }

    /// Two windows whose own editors are both focused (each window keeps its first responder): only the event's window
    /// tells them apart. Plain AppKit editors, because SwiftUI gives up a field's focus in a window that isn't key.
    func testAnotherWindowsPasteIsLeftAlone() throws {
        let pb = pasteboard(lines(40))
        var taken: [Int] = []
        let pair = (0..<2).map { i -> (window: TestWindow, catcher: PasteCatcherView) in
            let frame = NSRect(x: 0, y: 0, width: 200, height: 40)
            let host = NSView(frame: frame), catcher = PasteCatcherView(frame: frame), editor = NSTextView(frame: frame)
            host.addSubview(catcher)
            host.addSubview(editor)
            let w = TestWindow.make(host: host, size: frame.size, key: true)
            catcher.pasteboard = pb
            catcher.onPaste = { _ in taken.append(i) }
            XCTAssertTrue(w.makeFirstResponder(editor))
            return (w, catcher)
        }
        XCTAssertTrue(pair.allSatisfy { $0.window.firstResponder is NSTextView })
        for i in 0..<2 {
            let event = key("v", .command, in: pair[i].window)
            XCTAssertNotNil(pair[1 - i].catcher.handle(event), "the other window's monitor sees it too")
            XCTAssertNil(pair[i].catcher.handle(event))
        }
        XCTAssertEqual(taken, [0, 1])
    }

    /// The main chat and the side panel in one window: only the one being typed into takes the paste.
    func testOfTwoComposersInAWindowOnlyTheFocusedOneTakesIt() throws {
        let store = AppStore(demo: true)
        let w = TestWindow.make(VStack(spacing: 40) { composer(store); composer(store) }.environment(store).padding(20),
                                size: NSSize(width: 600, height: 400), key: true)
        wait { self.all(PasteCatcherView.self, in: w).count == 2 && self.fields(in: w).count == 2 }
        let catchers = all(PasteCatcherView.self, in: w)
        let pb = pasteboard(lines(40))
        catchers.forEach { $0.pasteboard = pb }
        for field in fields(in: w) {
            XCTAssertTrue(w.makeFirstResponder(field))
            wait(0.1)
            XCTAssertEqual(catchers.filter { $0.handle(key("v", .command, in: w)) == nil }.count, 1)
        }
        w.makeFirstResponder(nil)
        XCTAssertEqual(catchers.filter { $0.handle(key("v", .command, in: w)) == nil }.count, 0, "nothing focused")
        wait { UploadStub.contentTypes.count == 2 }
    }

    func testADisabledComposerOrOneThatCantUploadLeavesItAlone() throws {
        for (workspace, disabled) in [(nil, false), ("wA", true)] as [(String?, Bool)] {
            let store = AppStore(demo: true)
            let w = TestWindow.make(composer(store, workspace: workspace, disabled: disabled).environment(store), size: NSSize(width: 600, height: 200), key: true)
            wait { !self.all(PasteCatcherView.self, in: w).isEmpty }
            XCTAssertNil(all(PasteCatcherView.self, in: w)[0].onPaste)
        }
    }

    /// The catcher skips renders that change nothing, so a change that matters must still reach it.
    func testDisablingAndEnablingReachesTheCatcher() throws {
        let store = AppStore(demo: true), driver = Driver()
        let w = TestWindow.make(Driven(driver: driver, make: { self.composer(store, disabled: $0) }).environment(store), size: NSSize(width: 600, height: 200), key: true)
        wait { !self.all(PasteCatcherView.self, in: w).isEmpty }
        let catcher = all(PasteCatcherView.self, in: w)[0]
        XCTAssertNotNil(catcher.onPaste)
        driver.disabled = true
        wait { catcher.onPaste == nil }
        driver.disabled = false
        wait { catcher.onPaste != nil }
    }

    func testOneMonitorPerComposerAndNoneOffScreen() throws {
        let view = PasteCatcherView()
        XCTAssertFalse(view.isWatching)
        let host = NSView()
        let w = TestWindow.make(host: host, size: NSSize(width: 100, height: 100))
        host.addSubview(view)
        XCTAssertTrue(view.isWatching)
        view.removeFromSuperview()
        XCTAssertFalse(view.isWatching)
        host.addSubview(view)
        XCTAssertTrue(view.isWatching)
        w.contentView = nil
    }

    // MARK: Nothing is lost

    func testTextTypedBeforeAndDuringTheUploadIsKept() throws {
        UploadStub.held = true
        let c = try compose()
        c.type("before ")
        XCTAssertNil(c.catcher.handle(key("v", .command, in: c.window)))
        wait { UploadStub.contentTypes.count == 1 }
        c.type("and during")
        wait(0.2)
        shot(c, "uploading")
        UploadStub.release()
        wait { c.string.contains("stub-1.txt") }
        XCTAssertEqual(c.string, "before and during\n/uploads/wA/stub-1.txt\n")
        shot(c, "typed-text-kept")
    }

    func testAFailedUploadSaysSoAndKeepsTheText() throws {
        UploadStub.status = 500
        let c = try compose()
        c.type("my words")
        XCTAssertNil(c.catcher.handle(key("v", .command, in: c.window)))
        wait { c.store.toast != nil }
        XCTAssertEqual(c.store.toast?.hasPrefix("Couldn't attach the paste"), true)
        XCTAssertEqual(c.string, "my words")
        wait(0.2)
        shot(c, "upload-failed")
    }

    // MARK: Helpers

    private func lines(_ n: Int) -> String { (1...n).map { "line \($0)" }.joined(separator: "\n") }

    private func pasteboard(_ s: String) -> NSPasteboard {
        let pb = NSPasteboard.withUniqueName()
        pb.clearContents()
        pb.setString(s, forType: .string)
        pasteboards.append(pb)
        return pb
    }

    private func key(_ characters: String, _ flags: NSEvent.ModifierFlags, ignoring: String? = nil, in window: NSWindow? = nil, isRepeat: Bool = false) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window?.windowNumber ?? 0,
                         context: nil, characters: characters, charactersIgnoringModifiers: ignoring ?? characters, isARepeat: isRepeat, keyCode: 9)!
    }

    private func composer(_ store: AppStore, workspace: String? = "wA", disabled: Bool = false) -> some View {
        Composer(placeholder: "Ask for anything…", hint: "@ a session to point the agent at it", mentionables: [], disabled: disabled,
                 onSend: { _, _ in }, onMic: nil, uploadWorkspaceId: workspace)
    }

    @MainActor
    private struct Composed {
        let store: AppStore
        let window: TestWindow
        let catcher: PasteCatcherView
        /// What the box holds, read from its editor.
        var string: String { (window.firstResponder as? NSTextView)?.string ?? "<no editor>" }
        func type(_ s: String) {
            (window.firstResponder as? NSTextView)?.insertText(s, replacementRange: NSRange(location: NSNotFound, length: 0))
        }
    }

    /// One composer in its own window, focused, with `clipboard` on a private pasteboard (50 lines by default).
    private func compose(clipboard: String? = nil) throws -> Composed {
        let store = AppStore(demo: true)
        let view = composer(store).padding(20).frame(width: 640, height: 220, alignment: .bottom).background(Theme.page)
            .environment(store).environment(\.colorScheme, .dark)
        let w = TestWindow.make(view, size: NSSize(width: 640, height: 220), key: true)
        wait { !self.all(PasteCatcherView.self, in: w).isEmpty && !self.fields(in: w).isEmpty }
        let catcher = try XCTUnwrap(all(PasteCatcherView.self, in: w).first)
        catcher.pasteboard = pasteboard(clipboard ?? lines(50))
        // The composer also takes focus by itself 0.15 s after it appears.
        wait(0.3)
        if !(w.firstResponder is NSTextView) { XCTAssertTrue(w.makeFirstResponder(try XCTUnwrap(fields(in: w).first))) }
        wait { w.firstResponder is NSTextView }
        return Composed(store: store, window: w, catcher: catcher)
    }

    private func all<T: NSView>(_ type: T.Type, in window: NSWindow) -> [T] {
        func walk(_ v: NSView) -> [T] { ((v as? T).map { [$0] } ?? []) + v.subviews.flatMap(walk) }
        return window.contentView.map(walk) ?? []
    }

    private func fields(in window: NSWindow) -> [NSTextField] { all(NSTextField.self, in: window).filter(\.isEditable) }

    private func wait(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func wait(upTo: TimeInterval = 5, until done: () -> Bool) {
        let end = Date().addingTimeInterval(upTo)
        while !done() && Date() < end { wait(0.02) }
        XCTAssertTrue(done(), "timed out")
    }

    private func shot(_ c: Composed, _ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["SHEPHRD_PASTE_SHOTS"], let v = c.window.contentView else { return }
        c.window.appearance = NSAppearance(named: .darkAqua)
        v.layoutSubtreeIfNeeded()
        wait(0.2)
        guard let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return XCTFail("no bitmap") }
        v.cacheDisplay(in: v.bounds, to: rep)
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}

@Observable
private final class Driver { var disabled = false }

private struct Driven<V: View>: View {
    var driver: Driver
    var make: (Bool) -> V
    var body: some View { make(driver.disabled) }
}

/// Answers `POST …/uploads` in place of a server; `held` keeps the answers back until `release()`.
private final class UploadStub: URLProtocol {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var types: [String] = []
    nonisolated(unsafe) private static var waiting: [UploadStub] = []
    nonisolated(unsafe) static var held = false
    nonisolated(unsafe) static var status = 200

    static var contentTypes: [String] { lock.withLock { types } }

    static func reset() {
        lock.withLock { types = []; waiting = [] }
        held = false
        status = 200
    }

    static func release() {
        let stubs = lock.withLock { let w = waiting; waiting = []; return w }
        stubs.forEach { $0.answer() }
    }

    override class func canInit(with request: URLRequest) -> Bool { request.httpMethod == "POST" && request.url?.lastPathComponent == "uploads" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    private var n = 0

    override func startLoading() {
        Self.lock.withLock {
            Self.types.append(request.value(forHTTPHeaderField: "Content-Type") ?? "")
            n = Self.types.count
            if Self.held { Self.waiting.append(self) }
        }
        if !Self.held { answer() }
    }

    private func answer() {
        let ok = #"{"id":"stub-\#(n)","path":"/uploads/wA/stub-\#(n).txt","url":"","contentType":"text/plain","bytes":1,"width":null,"height":null}"#
        let body = Self.status == 200 ? ok : #"{"error":"the disk is full"}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
