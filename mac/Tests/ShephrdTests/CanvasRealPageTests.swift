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
            browser.webView.evaluateJavaScript("window.__ready = false; window.__err = ''; window.shephrdCanvas.ready().then(() => new Promise(r => { const t = () => { const e = window.shephrdCanvas._editor; (e && e.frames > 0 && !e.dirty) ? r() : setTimeout(t, 20) }; t() })).then(() => { window.__ready = true }).catch(e => { window.__err = String(e && e.stack || e) }); 0") { _, _ in }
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
            let tDrawn = Date()
            func js(_ code: String, timeout: TimeInterval = 8) -> String {
                var r = ""; var done = false
                browser.webView.evaluateJavaScript(code) { v, e in r = (v as? String) ?? (e.map { "ERR \($0)" } ?? ""); done = true }
                waitFor("js", timeout: timeout) { done }
                return r
            }
            let stages = js("document.visibilityState + ' | ' + (window.__stages || []).join('\\n')")
            print("STAGES (\(run)):\n\(stages)"); lines.append("STAGES \(run):\n\(stages)")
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

    /// F5: a Figma canvas in the real page. It asks for its image by hash, draws it once `provideAsset` answers, keeps imported nodes
    /// read-only, and `reveal` selects. Writes `canvas-real-figma.png` to `$NOMAC_OUT`.
    func testRealPageFigmaCanvasAssetsAndReveal() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CANVAS_REAL_PAGE"] == "1", "set CANVAS_REAL_PAGE=1")
        let dir = try XCTUnwrap(CanvasResources.directory)
        let hash = String(repeating: "c", count: 64)
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        func node(_ id: String, _ type: String, _ x: Int, _ y: Int, _ w: Int, _ h: Int, _ parent: String?, _ props: [String: Any]) -> [String: Any] {
            var p = props; p["figma"] = true; p["figmaId"] = id; p["figmaType"] = type
            return ["id": id, "type": type, "name": id, "x": x, "y": y, "w": w, "h": h, "parentId": parent as Any? ?? NSNull(), "props": p]
        }
        let nodes: [[String: Any]] = [
            node("F1", "FRAME", 0, 0, 390, 844, nil, ["fill": "#FFFFFF", "radius": 24]),
            node("T1", "TEXT", 24, 40, 340, 40, "F1", ["text": "Welcome back", "fontSize": 28, "fontWeight": 700, "color": "#0A1112"]),
            node("I1", "IMAGE", 24, 120, 342, 200, "F1", ["assetHash": hash, "assetExt": "png", "fit": "cover"]),
            node("B1", "RECT", 24, 700, 342, 56, "F1", ["fill": "#1B7B80", "radius": 14]),
        ]
        let scene = try JSONDecoder().decode(CanvasScene.self, from: JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "nodes": nodes]))
        let browser = CanvasBrowser(directory: dir, persistent: false)
        browser.caps = .figma
        _ = TestWindow.make(host: browser.webView, size: NSSize(width: 900, height: 700))
        var got: [CanvasMessage] = []
        browser.onMessage = { got.append($0) }
        waitFor("ready") { got.contains(.ready) }
        browser.load(scene, version: 1)
        waitFor("the page asks for the image") { got.contains(.assets(hashes: [hash])) }
        browser.provideAsset(hash: hash, data: Data(base64Encoded: png)!)
        func js(_ code: String) -> String {
            var r = ""; var done = false
            browser.webView.evaluateJavaScript(code) { v, e in r = (v as? String) ?? (e.map { "ERR \($0)" } ?? ""); done = true }
            waitFor("js") { done }
            return r
        }
        _ = js("window.shephrdCanvas.ready().then(() => { window.__ok = true }); 'started'")
        waitFor("a drawn frame") { js("String(!!window.__ok && window.shephrdCanvas._editor.frames > 0)") == "true" }
        browser.reveal("B1")
        waitFor("reveal selects the node") { js("JSON.stringify([...window.shephrdCanvas._editor.selection])") == "[\"B1\"]" }
        browser.reveal("missing")
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertEqual(js("JSON.stringify([...window.shephrdCanvas._editor.selection])"), "[\"B1\"]", "an unknown node leaves the selection alone")
        XCTAssertEqual(js("String(window.shephrdCanvas._editor.scene.fixed('B1'))"), "true", "imported nodes are read-only")
        waitFor("image bytes arrived") { js("String(window.shephrdCanvas._editor.scene.assets.size)") == "1" }
        XCTAssertFalse(got.contains { if case .error = $0 { return true } else { return false } }, "the page reported an error: \(got)")
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        var image: NSImage?; var snapped = false
        browser.webView.takeSnapshot(with: nil) { i, _ in image = i; snapped = true }
        waitFor("snapshot") { snapped }
        if let out = ProcessInfo.processInfo.environment["NOMAC_OUT"], let tiff = image?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
           let data = rep.representation(using: .png, properties: [:]) {
            try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try data.write(to: URL(fileURLWithPath: out + "/canvas-real-figma.png"))
        }
        browser.tearDown()
    }

    /// A bundle without the Skia wasm: `ready()` must reject (not hang) and the host must get an `error` message.
    func testMissingWasmRejectsAndReportsToHost() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CANVAS_REAL_PAGE"] == "1", "set CANVAS_REAL_PAGE=1")
        let src = try XCTUnwrap(CanvasResources.directory)
        let tmp = FileManager.default.temporaryDirectory.appending(path: "canvas-nowasm-\(UUID().uuidString)")
        try FileManager.default.copyItem(at: src, to: tmp)
        defer { try? FileManager.default.removeItem(at: tmp) }
        for f in try FileManager.default.contentsOfDirectory(atPath: tmp.path) where f.hasPrefix("canvaskit-") && f.hasSuffix(".wasm") {
            try FileManager.default.removeItem(at: tmp.appending(path: f))
        }
        let browser = CanvasBrowser(directory: tmp, persistent: false)
        _ = TestWindow.make(host: browser.webView, size: NSSize(width: 900, height: 600))
        var got: [CanvasMessage] = []
        browser.onMessage = { got.append($0) }
        waitFor("ready") { got.contains(.ready) }
        browser.webView.evaluateJavaScript("window.__r = 'pending'; window.shephrdCanvas.ready().then(() => { window.__r = 'resolved' }, (e) => { window.__r = 'rejected: ' + e.message }); 0") { _, _ in }
        var r = "pending"
        let end = Date().addingTimeInterval(40)
        while r == "pending" && Date() < end {
            var d = false
            browser.webView.evaluateJavaScript("window.__r") { v, _ in r = (v as? String) ?? "pending"; d = true }
            waitFor("poll", timeout: 5) { d }
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        }
        XCTAssertTrue(r.hasPrefix("rejected: "), "ready() rejects: \(r)")
        XCTAssertTrue(got.contains { if case .error = $0 { return true } else { return false } }, "the host got an error message: \(got)")
        if let out = ProcessInfo.processInfo.environment["NOMAC_OUT"] { try? "ready(): \(r)\nmessages: \(got)\n".write(toFile: out + "/canvas-missing-wasm.txt", atomically: true, encoding: .utf8) }
        browser.tearDown()
    }
}
