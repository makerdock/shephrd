import AppKit
import Observation
import SwiftUI
import XCTest
@testable import Shephrd

/// A message box keeps what was typed in it, per chat: switching to another chat or Session and back, or the view being
/// rebuilt, never loses it; it survives a relaunch; a send clears it.
@MainActor
final class ComposerDraftsTests: XCTestCase {
    @Observable final class Driver {
        var chat = "agent:wA"
        var shown = true
    }

    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    private func scratch() -> UserDefaults {
        let name = "dev.shephrd.test.drafts.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    // MARK: The store

    func testEachChatKeepsItsOwnDraft() {
        let drafts = ComposerDrafts(defaults: nil)
        drafts.set("one", for: "A")
        drafts.set("two", for: "B")
        XCTAssertEqual(drafts.text("A"), "one")
        XCTAssertEqual(drafts.text("B"), "two")
        XCTAssertEqual(drafts.text("C"), "")
    }

    func testADraftSurvivesARelaunch() {
        let defaults = scratch()
        let first = ComposerDrafts(defaults: defaults)
        first.set("half a thought", for: "A")
        first.flush("A")
        XCTAssertEqual(ComposerDrafts(defaults: defaults).text("A"), "half a thought")
    }

    func testTheDiskWriteWaitsForAQuietMoment() async throws {
        let defaults = scratch()
        let drafts = ComposerDrafts(defaults: defaults, delay: .milliseconds(50))
        drafts.set("typing", for: "A")
        XCTAssertNil(defaults.string(forKey: ComposerDrafts.prefix + "A"))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(defaults.string(forKey: ComposerDrafts.prefix + "A"), "typing")
    }

    func testClearingRemovesTheDraftFromDisk() {
        let defaults = scratch()
        let drafts = ComposerDrafts(defaults: defaults)
        drafts.set("sent soon", for: "A")
        drafts.flush("A")
        drafts.clear("A")
        XCTAssertEqual(ComposerDrafts(defaults: defaults).text("A"), "")
    }

    // MARK: The box

    private func fields(in window: NSWindow) -> [NSTextField] {
        func walk(_ v: NSView) -> [NSTextField] { ((v as? NSTextField).map { [$0] } ?? []) + v.subviews.flatMap(walk) }
        return (window.contentView.map(walk) ?? []).filter(\.isEditable)
    }

    private func wait(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func wait(upTo: TimeInterval = 5, until done: () -> Bool) {
        let end = Date().addingTimeInterval(upTo)
        while !done() && Date() < end { wait(0.02) }
        XCTAssertTrue(done(), "timed out")
    }

    private struct Harness: View {
        var driver: Driver
        var store: AppStore
        var body: some View {
            Group {
                if driver.shown {
                    Composer(placeholder: "Ask", hint: "", mentionables: [], onSend: { _, _ in }, onMic: nil, pasteChat: driver.chat)
                }
            }
            .padding(20).frame(width: 640, height: 200, alignment: .bottom)
            .environment(store)
        }
    }

    private func mount() -> (AppStore, Driver, TestWindow) {
        let store = AppStore(demo: true)
        let driver = Driver()
        let w = TestWindow.make(Harness(driver: driver, store: store), size: NSSize(width: 640, height: 200), key: true)
        wait { !self.fields(in: w).isEmpty }
        wait(0.3)
        return (store, driver, w)
    }

    private func typed(_ w: TestWindow) -> String { fields(in: w).first?.stringValue ?? "<none>" }

    private func type(_ s: String, in w: TestWindow) {
        if !(w.firstResponder is NSTextView) { w.makeFirstResponder(fields(in: w).first) }
        wait { w.firstResponder is NSTextView }
        (w.firstResponder as? NSTextView)?.insertText(s, replacementRange: NSRange(location: NSNotFound, length: 0))
        wait(0.1)
    }

    /// Writes the window to `$DRAFT_SHOTS/<name>.png` when that is set (the before/after proof of the PR).
    private func shot(_ w: TestWindow, _ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["DRAFT_SHOTS"], let v = w.contentView else { return }
        w.appearance = NSAppearance(named: .aqua)
        v.layoutSubtreeIfNeeded()
        wait(0.2)
        guard let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return }
        v.cacheDisplay(in: v.bounds, to: rep)
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }

    /// Waits up to 2 s for the box to read `expected`, shoots it, then asserts (so a failing run still has its picture).
    private func expectBox(_ w: TestWindow, _ expected: String, shot name: String, line: UInt = #line) {
        let end = Date().addingTimeInterval(2)
        while typed(w) != expected && Date() < end { wait(0.02) }
        shot(w, name)
        XCTAssertEqual(typed(w), expected, line: line)
    }

    /// The bug: type, switch to another chat, come back: the box was empty (or showed the other chat's words).
    func testDraftSurvivesSwitchingChatsAndBack() {
        let (_, driver, w) = mount()
        type("remember me", in: w)
        shot(w, "1-typed-in-chat-A")
        driver.chat = "agent:wB"
        expectBox(w, "", shot: "2-switched-to-chat-B")
        type("other chat", in: w)
        driver.chat = "agent:wA"
        expectBox(w, "remember me", shot: "3-back-in-chat-A")
        driver.chat = "agent:wB"
        expectBox(w, "other chat", shot: "4-back-in-chat-B")
    }

    func testDraftSurvivesTheBoxBeingRebuilt() {
        let (_, driver, w) = mount()
        type("still here", in: w)
        driver.shown = false
        wait { self.fields(in: w).isEmpty }
        driver.shown = true
        wait { self.typed(w) == "still here" }
    }
}
