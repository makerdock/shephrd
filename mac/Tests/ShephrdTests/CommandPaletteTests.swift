import AppKit
import Observation
import SwiftUI
import XCTest
@testable import Shephrd

/// The ⌘K palette in a real key window (`CommandPalette.swift`, `CommandPaletteRows.swift`). Regression guard for
/// "⌘K is stuck, the cursor is not active there": the search field must hold keyboard focus the moment the palette
/// opens (even when the composer had it, the main thread stalled a frame, or the window became key late), keys must
/// reach it, and its rows must come from one snapshot per opening, never re-ranked on a state update.
@MainActor
final class CommandPaletteTests: XCTestCase {
    /// RootView's arrangement: a focused composer-like field, the palette as an animated overlay.
    private struct Host: View {
        @Environment(AppStore.self) private var store
        @State private var text = ""
        @FocusState private var composer: Bool
        var body: some View {
            VStack { TextField("composer", text: $text).focused($composer); Spacer() }
                .frame(width: 900, height: 700)
                .onAppear { composer = true }
                .overlay { if store.showPalette { CommandPalette().transition(.opacity) } }
                .animation(.easeOut(duration: 0.12), value: store.showPalette)
        }
    }

    private var windows: [NSWindow] = []

    override func tearDown() {
        windows.forEach { $0.orderOut(nil) }
        windows = []
        super.tearDown()
    }

    private func spin(_ s: TimeInterval = 0.4) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }

    private func demoStore() -> AppStore {
        let store = AppStore(demo: true, prefs: UserDefaults(suiteName: "dev.shephrd.test.palette") ?? .standard)
        DemoData.load(into: store)
        store.connection = .demo
        return store
    }

    private func window(_ store: AppStore, key: Bool = true) -> NSWindow {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700), styleMask: [.titled],
                         backing: .buffered, defer: false)
        w.isReleasedWhenClosed = false
        w.contentView = NSHostingView(rootView: Host().environment(store))
        if key { w.makeKeyAndOrderFront(nil) } else { w.orderFront(nil) }
        windows.append(w)
        spin(0.3)
        return w
    }

    /// The field editor of the field with focus, if it is the palette's (it sits below the composer at the top).
    private func paletteEditor(_ w: NSWindow) -> NSTextView? {
        guard let tv = w.firstResponder as? NSTextView, let host = w.contentView else { return nil }
        let frame = tv.convert(tv.bounds, to: host)
        let composerTop = host.isFlipped ? frame.minY < 40 : frame.maxY > host.bounds.height - 40
        return composerTop ? nil : tv
    }

    private func key(_ w: NSWindow, code: UInt16, chars: String) {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber,
                                     context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)
            if let e { w.sendEvent(e) }
        }
        spin(0.2)
    }

    // MARK: Focus

    func testSearchFieldTakesFocusFromTheComposerOnOpen() {
        let store = demoStore()
        let w = window(store)
        XCTAssertNotNil(w.firstResponder as? NSTextView, "the composer has focus before ⌘K")
        XCTAssertNil(paletteEditor(w))
        store.showPalette = true
        spin()
        XCTAssertNotNil(paletteEditor(w), "the palette's search field has keyboard focus as soon as it opens")
    }

    func testSearchFieldTakesFocusAfterASlowFrame() {
        let store = demoStore()
        let w = window(store)
        store.showPalette = true
        Thread.sleep(forTimeInterval: 0.5) // The main thread busy right after ⌘K (a big state apply, a layout pass).
        spin()
        XCTAssertNotNil(paletteEditor(w))
    }

    func testSearchFieldHasFocusWhenTheWindowBecomesKeyLate() {
        let store = demoStore()
        let w = window(store, key: false)
        store.showPalette = true
        spin(0.3)
        w.makeKeyAndOrderFront(nil)
        spin()
        XCTAssertNotNil(paletteEditor(w))
    }

    // MARK: Keys

    func testTypingFiltersAndReturnOpensTheMatch() throws {
        let store = demoStore()
        let w = window(store)
        store.showPalette = true
        spin()
        let field = try XCTUnwrap(paletteEditor(w))
        field.insertText("lvs", replacementRange: NSRange(location: NSNotFound, length: 0))
        spin(0.2)
        XCTAssertEqual(field.string, "lvs")
        key(w, code: 36, chars: "\r")
        XCTAssertFalse(store.showPalette, "Return closes the palette")
        XCTAssertEqual(store.selectedWorkspace?.displayName, "levanto-sage", "…and opens the best fuzzy match")
    }

    func testArrowsMoveAndEscapeCloses() throws {
        let store = demoStore()
        let w = window(store)
        let current = store.selectedWorkspace?.id
        store.showPalette = true
        spin()
        let first = PaletteRowsCache().rows(for: "", in: store).workspaces.map(\.workspace.id)
        XCTAssertGreaterThan(first.count, 1)
        // ↓ then ↑ then ↓ lands on the second Workspace row.
        key(w, code: 125, chars: String(UnicodeScalar(NSDownArrowFunctionKey)!))
        key(w, code: 126, chars: String(UnicodeScalar(NSUpArrowFunctionKey)!))
        key(w, code: 125, chars: String(UnicodeScalar(NSDownArrowFunctionKey)!))
        key(w, code: 36, chars: "\r")
        XCTAssertFalse(store.showPalette)
        XCTAssertEqual(store.selectedWorkspaceId, first[1])
        XCTAssertNotEqual(store.selectedWorkspaceId, current)

        store.showPalette = true
        spin()
        XCTAssertNotNil(paletteEditor(w), "focus again on the second opening")
        key(w, code: 53, chars: "\u{1b}")
        XCTAssertFalse(store.showPalette, "Esc closes")
    }

    // MARK: Off the render path

    func testRowsDoNotObserveTheStoreAfterTheSnapshot() {
        let store = demoStore()
        let cache = PaletteRowsCache()
        _ = cache.rows(for: "", in: store)
        let cached = Flag(), live = Flag()
        withObservationTracking {
            _ = cache.rows(for: "", in: store)
            _ = cache.rows(for: "cap", in: store)
        } onChange: { cached.set() }
        // The control: ranking straight from the store (what the palette's body did before) is invalidated.
        withObservationTracking { _ = store.paletteWorkspaces(query: "") } onChange: { live.set() }
        if let st = store.state { store.apply(.state(st)) }
        store.select(workspace: store.workspaces.last?.id ?? "")
        XCTAssertTrue(live.value, "control: a state update invalidates a body that reads the store")
        XCTAssertFalse(cached.value, "a state update while the palette is open doesn't re-render or re-rank it")
        XCTAssertEqual(cache.snapshots, 1, "one snapshot per opening")
    }

    func testRowsAreMemoizedPerQuery() {
        let store = demoStore()
        let cache = PaletteRowsCache()
        let a = cache.rows(for: "cap", in: store).ids
        store.state?.workspaces.removeAll()
        XCTAssertEqual(cache.rows(for: "cap", in: store).ids, a, "the same query returns the cached rows")
        XCTAssertFalse(cache.rows(for: "", in: store).isEmpty, "a new query ranks the opening's snapshot, not the live store")
    }

    func testStaysFastWithAHundredWorkspacesAndProjects() throws {
        let store = demoStore()
        let base = try XCTUnwrap(store.state?.workspaces.first)
        let template = try XCTUnwrap(base.orchestrators.first)
        store.state?.workspaces = (0..<100).map { i in
            var ws = base
            ws.id = "w\(i)"
            ws.name = "workspace-\(i)-\(["capacitr", "levanto", "simfleet", "shephrd"][i % 4])"
            ws.root = "/tmp/ws\(i)"
            var o = template
            o.id = "w\(i):t1"
            o.workspaceId = ws.id
            o.name = "Project \(i) share links staging"
            ws.orchestrators = [o]
            return ws
        }
        XCTAssertEqual(store.workspaces.count, 100)
        let start = Date()
        let cache = PaletteRowsCache()
        var shown = 0
        // Typing "share links" one character at a time, then deleting it.
        let typed = "share links"
        let queries = (0...typed.count).map { String(typed.prefix($0)) } + (0..<typed.count).reversed().map { String(typed.prefix($0)) }
        for q in queries { shown += cache.rows(for: q, in: store).ids.count }
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertGreaterThan(shown, 0)
        XCTAssertEqual(cache.snapshots, 1)
        XCTAssertLessThan(elapsed, 0.5, "the snapshot and \(queries.count) queries over 200 rows take \(elapsed) s")
    }
}

/// A flag an observation callback can set from any thread.
private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = false
    func set() { lock.withLock { on = true } }
    var value: Bool { lock.withLock { on } }
}
