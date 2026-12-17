import AppKit
import WebKit
import XCTest
@testable import Shephrd

/// The host contract end to end against a tiny stand-in page (the real one is built by mac/web/canvas): the scheme serves it
/// under the canvas CSP, the page posts `ready`, takes `load`, and its `save` comes back through the bridge allowlist. Also
/// times the first open against a reopen (written to `$NOMAC_OUT/canvas-load-timing.txt` when set).
@MainActor
final class CanvasPageHostTests: XCTestCase {
    private var dir: URL!

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("canvas-page-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Self.page.write(to: dir.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        // An empty but valid wasm module: the page compiles it, which only works under 'wasm-unsafe-eval'.
        try Data([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).write(to: dir.appendingPathComponent("engine-0a1b2c3d4e.wasm"))
        try Self.script.write(to: dir.appendingPathComponent("page-9f8e7d6c5b.js"), atomically: true, encoding: .utf8)
    }

    override func tearDown() async throws {
        TestWindow.closeAll()
        try? FileManager.default.removeItem(at: dir)
    }

    static let page = """
    <!doctype html><meta charset="utf-8"><body><script src="page-9f8e7d6c5b.js"></script>
    """

    /// Posts `ready` after compiling the wasm (CSP) and trying a fetch of a foreign origin (must fail).
    static let script = """
    (async () => {
      const post = (m) => window.webkit.messageHandlers.canvas.postMessage(m);
      let wasm = false, net = 'blocked';
      try { await WebAssembly.compile(await (await fetch('engine-0a1b2c3d4e.wasm')).arrayBuffer()); wasm = true; } catch (e) {}
      try { await fetch('https://example.com/'); net = 'open'; } catch (e) {}
      let base = 0;
      window.shephrdCanvas = {
        load(scene, version) { base = version; post({type: 'save', baseVersion: base, scene: {schemaVersion: 1, nodes: scene.nodes.concat([
          {id: 'echo', type: 'RECT', name: 'wasm=' + wasm + ' net=' + net, x: 0, y: 0, w: 1, h: 1, parentId: null, props: {}}])}}); },
        saved(version) { base = version; },
        setTheme() {},
      };
      post({type: 'ready', schemaVersion: 1});
      post({type: 'evil', payload: 'dropped'});
    })();
    """


    private func waitFor(_ what: String, timeout: TimeInterval = 10, _ done: () -> Bool) {
        let end = Date().addingTimeInterval(timeout)
        while !done() && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertTrue(done(), "timed out: \(what)")
    }

    func testPageLoadsUnderTheCSPTakesALoadAndSavesThroughTheBridge() {
        let browser = CanvasBrowser(directory: dir, persistent: false)
        _ = TestWindow.make(host: browser.webView, size: NSSize(width: 400, height: 300))
        var got: [CanvasMessage] = []
        browser.onMessage = { got.append($0) }
        waitFor("ready") { got.contains(.ready) }
        XCTAssertNil(browser.failure)
        browser.load(CanvasScene(nodes: []), version: 7)
        waitFor("save") { got.contains { if case .save = $0 { return true } else { return false } } }
        guard case .save(let base, let scene)? = got.first(where: { if case .save = $0 { return true } else { return false } }) else { return XCTFail() }
        XCTAssertEqual(base, 7)
        XCTAssertEqual(scene.nodes.first?.name, "wasm=true net=blocked", "wasm compiles under 'wasm-unsafe-eval'; no network")
        XCTAssertEqual(got.filter { $0 == .ready }.count, 1)
        XCTAssertFalse(got.contains { if case .error = $0 { return true } else { return false } }, "the unknown message was dropped, not parsed")
        browser.tearDown()
    }

    /// A `load` sent before the page is ready runs once it is (the viewer asks the server while the page boots).
    func testALoadBeforeReadyIsQueued() {
        let browser = CanvasBrowser(directory: dir, persistent: false)
        _ = TestWindow.make(host: browser.webView, size: NSSize(width: 400, height: 300))
        var got: [CanvasMessage] = []
        browser.onMessage = { got.append($0) }
        browser.load(CanvasScene(nodes: []), version: 2)
        browser.load(CanvasScene(nodes: []), version: 5)   // replaces the queued one
        waitFor("save") { got.contains { if case .save = $0 { return true } else { return false } } }
        let saves = got.compactMap { m -> Int? in if case .save(let b, _) = m { return b } else { return nil } }
        XCTAssertEqual(saves, [5])
        browser.tearDown()
    }

    func testANavigationAwayFromThePageIsCancelled() {
        let browser = CanvasBrowser(directory: dir, persistent: false)
        _ = TestWindow.make(host: browser.webView, size: NSSize(width: 400, height: 300))
        var ready = false
        browser.onMessage = { if $0 == .ready { ready = true } }
        waitFor("ready") { ready }
        browser.webView.evaluateJavaScript("location.href = 'https://example.com/'")
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        XCTAssertEqual(browser.webView.url?.scheme, CanvasResources.scheme)
        browser.tearDown()
    }

    /// First open vs a reopen with the canvas's persistent store (not asserted: a number for the PR).
    func testFirstOpenAndReopenTimings() throws {
        var lines: [String] = []
        for run in ["first open", "reopen"] {
            let t0 = Date()
            let browser = CanvasBrowser(directory: dir, persistent: true)
            _ = TestWindow.make(host: browser.webView, size: NSSize(width: 400, height: 300))
            var ready = false
            browser.onMessage = { if $0 == .ready { ready = true } }
            waitFor("ready (\(run))") { ready }
            lines.append("\(run): ready after \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
            browser.tearDown()
            browser.webView.removeFromSuperview()
        }
        let text = lines.joined(separator: "\n") + "\n"
        print(text)
        if let out = ProcessInfo.processInfo.environment["NOMAC_OUT"] {
            try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try text.write(toFile: out + "/canvas-load-timing.txt", atomically: true, encoding: .utf8)
        }
    }
}
