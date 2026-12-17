import AppKit
import WebKit
import XCTest
@testable import Shephrd

/// The real bundled canvas page (`Resources/Canvas`, ~14 MB with the Skia wasm) opened in a real WKWebView through
/// `CanvasSchemeHandler`: it must draw a scene, and its cold open is timed against a cached reopen. Off by default (it needs
/// WebGL and a window server): run with `CANVAS_REAL_PAGE=1`. Writes `canvas-real-*.png` and `canvas-real-timing.txt` to `$NOMAC_OUT`.
@MainActor
final class CanvasRealPageTests: XCTestCase {
    static let sceneJSON = """
    {"schemaVersion":1,"nodes":[
     {"id":"card","type":"FRAME","name":"Card","x":40,"y":40,"w":320,"h":0,"parentId":null,"props":{"fill":"#FFFFFF","radius":16,"stroke":"#DDE3E3","layout":{"mode":"VERTICAL","gap":12,"padding":20,"counter":"STRETCH","hugH":true}}},
     {"id":"hero","type":"RECT","name":"Hero","x":0,"y":0,"w":280,"h":140,"parentId":"card","props":{"fill":"#1B7B80","radius":10}},
     {"id":"title","type":"TEXT","name":"Title","x":0,"y":0,"w":0,"h":0,"parentId":"card","props":{"text":"Weekly digest","autoW":true,"fontSize":22,"fontWeight":700}},
     {"id":"dot","type":"RECT","name":"Dot","x":420,"y":60,"w":120,"h":120,"parentId":null,"props":{"fill":"#F59E0B","radius":60}}
    ]}
    """

    private func waitFor(_ what: String, timeout: TimeInterval = 25, _ done: () -> Bool) {
        let end = Date().addingTimeInterval(timeout)
        while !done() && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertTrue(done(), "timed out: \(what)")
    }

    func testRealPageDrawsAndTimesColdVsCachedOpen() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CANVAS_REAL_PAGE"] == "1", "set CANVAS_REAL_PAGE=1")
        let dir = try XCTUnwrap(CanvasResources.directory, "the bundled Resources/Canvas folder")
        let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        let wasm = try XCTUnwrap(names.first { $0.hasPrefix("canvaskit-") && $0.hasSuffix(".wasm") })
        XCTAssertTrue(CanvasResources.cacheControl(forFile: wasm).contains("immutable"), "the Skia wasm is long-lived")
        XCTAssertTrue(CanvasResources.cacheControl(forFile: "index.html").contains("no-store"))
        let sizes = names.reduce(0) { $0 + ((try? FileManager.default.attributesOfItem(atPath: dir.appending(path: $1).path)[.size] as? Int) ?? 0) }
        let scene = try JSONDecoder().decode(CanvasScene.self, from: Data(Self.sceneJSON.utf8))
        var lines = ["bundle: \(names.count) files, \(sizes / 1024) KB, wasm \(wasm)"]
        let out = ProcessInfo.processInfo.environment["NOMAC_OUT"]
        if let out { try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true) }

        for run in ["cold", "cached"] {
            let t0 = Date()
            let browser = CanvasBrowser(directory: dir, persistent: true)
            _ = TestWindow.make(host: browser.webView, size: NSSize(width: 900, height: 600))
            var got: [CanvasMessage] = []
            browser.onMessage = { got.append($0) }
            waitFor("ready (\(run))") { got.contains(.ready) }
            // Hook the page's console and errors from document start (reload once so the hook is in before the page's code).
            browser.webView.configuration.userContentController.addUserScript(WKUserScript(source: """
              window.__console = [];
              for (const k of ['log', 'info', 'warn', 'error']) { const o = console[k].bind(console); console[k] = (...a) => { window.__console.push(k + ': ' + a.map(String).join(' ').slice(0, 300)); o(...a); }; }
              addEventListener('error', (e) => window.__console.push('onerror: ' + e.message + ' @' + e.filename + ':' + e.lineno));
              addEventListener('unhandledrejection', (e) => window.__console.push('unhandledrejection: ' + String(e.reason && e.reason.stack || e.reason).slice(0, 600)));
              """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            got.removeAll()
            browser.reload()
            waitFor("ready again (\(run))") { got.contains(.ready) }
            let tReady = Date()
            browser.load(scene, version: 1)
            var drawn = false
            // Kick off the engine and poll a flag (evaluateJavaScript cannot return a Promise).
            browser.webView.evaluateJavaScript("window.__ready = false; window.__err = ''; window.shephrdCanvas.ready().then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))).then(() => { window.__ready = true }).catch(e => { window.__err = String(e && e.stack || e) }); 0") { _, _ in }
            var state = ""
            let deadline = Date().addingTimeInterval(25)
            while !drawn && Date() < deadline {
                var polled = false
                browser.webView.evaluateJavaScript("String(window.__ready) + '|' + String(window.__err)") { v, _ in state = (v as? String) ?? "?"; polled = true }
                waitFor("poll", timeout: 5) { polled }
                if state.hasPrefix("true|") { drawn = true; break }
                if !state.hasSuffix("|") && !state.hasSuffix("|undefined") { break }   // the engine rejected: stop waiting
                RunLoop.main.run(until: Date().addingTimeInterval(0.1))
            }
            print("draw state (\(run)): \(state)"); lines.append("draw state \(run): \(state)")
            XCTAssertTrue(drawn, "first drawn frame (\(run)): \(state)")
            if !drawn {
                var c = ""; var done = false
                browser.webView.evaluateJavaScript("(window.__console || []).join('\\n')") { v, _ in c = (v as? String) ?? ""; done = true }
                waitFor("console", timeout: 5) { done }
                print("PAGE CONSOLE (\(run)):\n\(c)"); lines.append("PAGE CONSOLE \(run):\n\(c)")
            }
            if !drawn {   // probe the pieces one by one inside the page: fetch each heavy file, compile the wasm, import the entry
                let heavy = names.filter { $0.hasSuffix(".wasm") || $0.hasSuffix(".ttf") }
                let js = names.first { $0.hasPrefix("canvas-") && $0.hasSuffix(".js") } ?? ""
                browser.webView.evaluateJavaScript("""
                  window.__diag = []; const t0 = performance.now(); const log = (m) => window.__diag.push(Math.round(performance.now() - t0) + 'ms ' + m);
                  (async () => {
                    for (const f of [\(heavy.map { "'\($0)'" }.joined(separator: ","))]) {
                      try { const r = await fetch(f); const b = await r.arrayBuffer(); log('fetch ' + f + ' ' + r.status + ' ' + r.headers.get('content-type') + ' ' + b.byteLength + 'B');
                            if (f.endsWith('.wasm')) { try { await WebAssembly.compile(b); log('compile ok ' + f); } catch (e) { log('compile FAILED ' + f + ' ' + e); } } }
                      catch (e) { log('fetch FAILED ' + f + ' ' + e); }
                    }
                    try { await import('./\(js)'); log('import entry ok'); } catch (e) { log('import entry FAILED ' + e); }
                    log('done');
                  })(); 0
                  """) { _, _ in }
                var out = ""
                let end = Date().addingTimeInterval(40)
                while Date() < end && !out.hasSuffix("done") {
                    var polled = false
                    browser.webView.evaluateJavaScript("(window.__diag || []).join('\\n')") { v, _ in out = (v as? String) ?? ""; polled = true }
                    waitFor("diag poll", timeout: 5) { polled }
                    RunLoop.main.run(until: Date().addingTimeInterval(0.3))
                }
                print("PROBE (\(run)):\n\(out)"); lines.append("PROBE \(run):\n\(out)")
            }
            let tDrawn = Date()
            XCTAssertNil(browser.failure)
            XCTAssertFalse(got.contains { if case .error = $0 { return true } else { return false } }, "the page reported an error: \(got)")
            // a real screenshot, and it must not be blank
            var image: NSImage?
            var snapped = false
            browser.webView.takeSnapshot(with: nil) { i, _ in image = i; snapped = true }
            waitFor("snapshot (\(run))") { snapped }
            let rep = image?.tiffRepresentation.flatMap { NSBitmapImageRep(data: $0) }
            let png = rep?.representation(using: .png, properties: [:])
            if let out, let png { try png.write(to: URL(fileURLWithPath: out + "/canvas-real-\(run).png")) }
            var colors = Set<UInt32>()
            if let rep { for x in stride(from: 0, to: rep.pixelsWide, by: 7) { for y in stride(from: 0, to: rep.pixelsHigh, by: 7) {
                if let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) {
                    colors.insert(UInt32(c.redComponent * 255) << 16 | UInt32(c.greenComponent * 255) << 8 | UInt32(c.blueComponent * 255)) } } } }
            XCTAssertGreaterThan(colors.count, 3, "the snapshot is not a blank page")
            lines.append("\(run): ready \(Int(tReady.timeIntervalSince(t0) * 1000)) ms, first drawn frame \(Int(tDrawn.timeIntervalSince(t0) * 1000)) ms, \(colors.count) distinct sampled colours")
            browser.tearDown()
            browser.webView.removeFromSuperview()
        }
        let text = lines.joined(separator: "\n") + "\n"
        print(text)
        if let out { try text.write(toFile: out + "/canvas-real-timing.txt", atomically: true, encoding: .utf8) }
    }
}
