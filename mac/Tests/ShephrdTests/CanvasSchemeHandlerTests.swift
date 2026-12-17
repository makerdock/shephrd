import WebKit
import XCTest
@testable import Shephrd

/// A scheme task that records what the handler answered.
@MainActor
private final class FakeSchemeTask: NSObject, WKURLSchemeTask {
    let request: URLRequest
    var response: HTTPURLResponse?
    var body = Data()
    var finished = false
    var error: (any Error)?
    init(_ url: String) { request = URLRequest(url: URL(string: url)!) }
    func didReceive(_ response: URLResponse) { self.response = response as? HTTPURLResponse }
    func didReceive(_ data: Data) { body.append(data) }
    func didFinish() { finished = true }
    func didFailWithError(_ error: any Error) { self.error = error }
}

/// `CanvasSchemeHandler`: the bundled folder only, the CSP on the canvas alone, `wasm` served as `application/wasm`, and the
/// cache split (hashed wasm/js immutable, `index.html` never cached).
@MainActor
final class CanvasSchemeHandlerTests: XCTestCase {
    private var dir: URL!
    private var outside: URL!

    override func setUp() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("canvas-test-\(UUID().uuidString)")
        dir = root.appendingPathComponent("Canvas")
        outside = root.appendingPathComponent("secret.txt")
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("assets"), withIntermediateDirectories: true)
        try "<html>page</html>".write(to: dir.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        try "console.log(1)".write(to: dir.appendingPathComponent("canvas-3fa9c1d2.js"), atomically: true, encoding: .utf8)
        try Data([0, 0x61, 0x73, 0x6d]).write(to: dir.appendingPathComponent("assets/engine-9b8c7d6e5f.wasm"))
        for f in ["assets/InterVariable-4989b12592.ttf", "assets/Mono-0a1b2c3d4e.otf", "assets/Inter-9f8e7d6c5b.woff2", "assets/Inter.ttf"] {
            try Data([0, 1, 0, 0]).write(to: dir.appendingPathComponent(f))
        }
        try "plain".write(to: dir.appendingPathComponent("canvas.js"), atomically: true, encoding: .utf8)
        try "SECRET".write(to: outside, atomically: true, encoding: .utf8)
        try FileManager.default.createSymbolicLink(at: dir.appendingPathComponent("link.txt"), withDestinationURL: outside)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: dir.deletingLastPathComponent()) }

    private func serve(_ url: String) -> FakeSchemeTask {
        let task = FakeSchemeTask(url)
        CanvasSchemeHandler(directory: dir).webView(WKWebView(), start: task)
        return task
    }

    // MARK: What it serves

    func testServesTheBundledFilesWithTheirTypes() {
        let html = serve("shephrd-canvas://page/index.html")
        XCTAssertEqual(html.response?.statusCode, 200)
        XCTAssertEqual(html.response?.value(forHTTPHeaderField: "Content-Type"), "text/html")
        XCTAssertEqual(String(decoding: html.body, as: UTF8.self), "<html>page</html>")
        XCTAssertTrue(html.finished)
        XCTAssertEqual(serve("shephrd-canvas://page/canvas-3fa9c1d2.js").response?.value(forHTTPHeaderField: "Content-Type"), "text/javascript")
    }

    func testWasmIsServedAsApplicationWasm() {
        let wasm = serve("shephrd-canvas://page/assets/engine-9b8c7d6e5f.wasm")
        XCTAssertEqual(wasm.response?.value(forHTTPHeaderField: "Content-Type"), "application/wasm")
        XCTAssertEqual(wasm.body, Data([0, 0x61, 0x73, 0x6d]))
        XCTAssertEqual(CanvasResources.mimeType("WASM"), "application/wasm")
        XCTAssertEqual(CanvasResources.mimeType("bin"), "application/octet-stream")
    }

    // MARK: What it refuses

    func testRejectsTraversalOtherHostsAndEscapes() {
        for bad in ["shephrd-canvas://page/../secret.txt", "shephrd-canvas://page/assets/../../secret.txt", "shephrd-canvas://page/%2e%2e/secret.txt",
                    "shephrd-canvas://page/assets/%2E%2E/%2E%2E/secret.txt", "shephrd-canvas://page/./index.html",
                    "shephrd-canvas://page/assets%5C..%5Csecret.txt",
                    "shephrd-canvas://evil/index.html", "shephrd-canvas://page.evil/index.html", "shephrd-canvas://user@page/index.html",
                    "shephrd-canvas://page:99/index.html", "shephrd-canvas:///index.html",
                    "https://page/index.html", "shephrd-prdiff://page/index.html", "file:///etc/passwd",
                    "shephrd-canvas://page/", "shephrd-canvas://page", "shephrd-canvas://page/assets", "shephrd-canvas://page/missing.js",
                    "shephrd-canvas://page/link.txt"] {
            let t = serve(bad)
            XCTAssertNil(t.response, bad)
            XCTAssertNotNil(t.error, bad)
            XCTAssertNil(t.body.range(of: Data("SECRET".utf8)), bad)
        }
    }

    func testResolveStaysInsideTheFolder() {
        XCTAssertNotNil(CanvasSchemeHandler.resolve(URL(string: "shephrd-canvas://page/index.html")!, in: dir))
        XCTAssertNil(CanvasSchemeHandler.resolve(URL(string: "shephrd-canvas://page/link.txt")!, in: dir), "a symlink out of the folder")
    }

    func testNoBundledFolderServesNothing() {
        let task = FakeSchemeTask("shephrd-canvas://page/index.html")
        CanvasSchemeHandler(directory: nil).webView(WKWebView(), start: task)
        XCTAssertNotNil(task.error)
    }

    // MARK: CSP: the canvas only

    func testCanvasCSPIsExactlyThePageContract() {
        XCTAssertEqual(CanvasResources.csp, "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'")
        XCTAssertEqual(serve("shephrd-canvas://page/index.html").response?.value(forHTTPHeaderField: "Content-Security-Policy"), CanvasResources.csp)
    }

    func testWasmUnsafeEvalIsOnTheCanvasOnly() {
        XCTAssertTrue(CanvasResources.csp.contains("'wasm-unsafe-eval'"))
        XCTAssertFalse(PRDiffResources.csp.contains("wasm"), "the PR diff page keeps its CSP")
        XCTAssertEqual(PRDiffResources.csp, "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:")
        XCTAssertNotEqual(CanvasResources.scheme, PRDiffResources.scheme)
        XCTAssertNotEqual(CanvasResources.scheme, ArtifactWeb.scheme, "its own origin")
        // The PR diff handler answers with its own CSP, never the canvas's.
        let task = FakeSchemeTask("shephrd-prdiff://page/index.html")
        PRDiffSchemeHandler().webView(WKWebView(), start: task)
        if let csp = task.response?.value(forHTTPHeaderField: "Content-Security-Policy") { XCTAssertFalse(csp.contains("wasm")) }
    }

    // MARK: Caching: hashed files immutable, index.html never

    func testCacheHeaderSplit() {
        let immutable = "public, max-age=31536000, immutable"
        XCTAssertEqual(serve("shephrd-canvas://page/canvas-3fa9c1d2.js").response?.value(forHTTPHeaderField: "Cache-Control"), immutable)
        XCTAssertEqual(serve("shephrd-canvas://page/assets/engine-9b8c7d6e5f.wasm").response?.value(forHTTPHeaderField: "Cache-Control"), immutable)
        XCTAssertEqual(serve("shephrd-canvas://page/index.html").response?.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        XCTAssertEqual(serve("shephrd-canvas://page/canvas.js").response?.value(forHTTPHeaderField: "Cache-Control"), "no-store", "an unhashed name can change under it")
    }

    func testHashedFontsAreImmutableAndTypedAndUnhashedOnesAreNot() {
        let immutable = "public, max-age=31536000, immutable"
        for (file, mime) in [("InterVariable-4989b12592.ttf", "font/ttf"), ("Mono-0a1b2c3d4e.otf", "font/otf"), ("Inter-9f8e7d6c5b.woff2", "font/woff2")] {
            let t = serve("shephrd-canvas://page/assets/\(file)")
            XCTAssertEqual(t.response?.value(forHTTPHeaderField: "Cache-Control"), immutable, file)
            XCTAssertEqual(t.response?.value(forHTTPHeaderField: "Content-Type"), mime, file)
        }
        XCTAssertEqual(serve("shephrd-canvas://page/assets/Inter.ttf").response?.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        XCTAssertEqual(serve("shephrd-canvas://page/index.html").response?.value(forHTTPHeaderField: "Cache-Control"), "no-store")
    }

    func testWhatCountsAsContentHashed() {
        for hashed in ["canvas-3fa9c1d2.js", "engine.9b8c7d6e5f.wasm", "index-Ab12Cd34.mjs", "chunk_0a1b2c3d4e.js", "InterVariable-4989b12592.ttf", "Mono-0a1b2c3d4e.otf", "Inter-9f8e7d6c5b.woff2"] {
            XCTAssertTrue(CanvasResources.isContentHashed(hashed), hashed)
        }
        for plain in ["index.html", "canvas.js", "engine.wasm", "canvas-rendering.js", "canvas-1234.js", "style-3fa9c1d2.css", "3fa9c1d2.js", "x-3fa9c1d2.json", "Inter.ttf", "Inter-Variable.woff2"] {
            XCTAssertFalse(CanvasResources.isContentHashed(plain), plain)
        }
    }

    func testTheCanvasHasItsOwnPersistentStoreAndNoOtherWebViewUsesIt() {
        let canvas = CanvasBrowser(directory: dir)
        XCTAssertTrue(canvas.webView.configuration.websiteDataStore.isPersistent)
        XCTAssertNotNil(canvas.webView.configuration.urlSchemeHandler(forURLScheme: CanvasResources.scheme))
        XCTAssertNil(canvas.webView.configuration.urlSchemeHandler(forURLScheme: ArtifactWeb.scheme))
        let isolated = CanvasBrowser(directory: dir, persistent: false)
        XCTAssertFalse(isolated.webView.configuration.websiteDataStore.isPersistent)
        XCTAssertFalse(canvas.webView.configuration.websiteDataStore === isolated.webView.configuration.websiteDataStore)
        canvas.tearDown(); isolated.tearDown()
    }
}
