import AppKit
import SwiftUI
import WebKit

/// The design canvas: the bundled page (`Resources/Canvas`, built from `mac/web/canvas`) in a WKWebView. Like the PR diff page
/// it is served from its own scheme (`shephrd-canvas://page/…`, so its own origin) by `CanvasSchemeHandler`, which reads only
/// the bundled folder and adds a CSP with no network; navigation never leaves the page (a clicked link opens in the browser).
///
/// Swift → page: `load`, `saved`, `setTheme` on `window.shephrdCanvas` (JSON through `evaluateJavaScript`).
/// ⌘V: `CanvasPageWebView` reads the pasteboard in Swift and calls `paste` (CanvasPasteboard.swift).
/// Page → Swift: `CanvasMessage` through the `canvas` script message handler (a strict allowlist, `CanvasBridge.swift`).
enum CanvasResources {
    static let scheme = "shephrd-canvas"
    static let entryURL = URL(string: "\(scheme)://page/index.html")!

    /// The bundled page's folder: `Shephrd.app/Contents/Resources/Canvas` (scripts/bundle.sh copies it), else SwiftPM's
    /// resource bundle (`swift run`, `swift test`). Nil when the folder has no `index.html` (the page isn't built yet).
    static let directory: URL? = {
        if let r = Bundle.main.resourceURL?.appending(path: "Canvas"), hasIndex(r) { return r }
        #if SWIFT_PACKAGE
        if let r = Bundle.module.url(forResource: "Canvas", withExtension: nil), hasIndex(r) { return r }
        #endif
        return nil
    }()

    private static func hasIndex(_ dir: URL) -> Bool { FileManager.default.fileExists(atPath: dir.appending(path: "index.html").path) }

    /// `'wasm-unsafe-eval'` is allowed for this page only (the engine is WebAssembly): the PR diff and artifact handlers keep
    /// theirs, and `CanvasSchemeHandlerTests` asserts both. Still no network: `connect-src 'self'` is the page's own scheme.
    static let csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'"

    /// The canvas's own persistent website data store (macOS 14+ `forIdentifier:`): the only one that reaches disk, used by no
    /// other web view (artifacts and the PR diff keep non-persistent stores), so the canvas origin never shares storage with them.
    static let dataStoreID = UUID(uuidString: "5C1A0CA4-7E5D-4B7E-9D0A-0C4A5E00C1A5")!

    /// `Cache-Control` per file. A content-hashed `.js` / `.mjs` / `.wasm` / `.ttf` / `.otf` / `.woff2` (`engine-3fa9c1d2.wasm`, `InterVariable-4989b12592.ttf`: the last `-`/`.`/`_` part of
    /// the name is 8+ letters and digits with a digit in it) never changes under its name: long-lived and immutable, so
    /// the wasm is fetched and compiled once. Everything else (`index.html`, which names the hashed files) is `no-store`.
    static func cacheControl(forFile name: String) -> String {
        isContentHashed(name) ? "public, max-age=31536000, immutable" : "no-store"
    }

    static func isContentHashed(_ name: String) -> Bool {
        let parts = name.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count >= 2, ["js", "mjs", "wasm", "ttf", "otf", "woff2"].contains(parts.last!.lowercased()) else { return false }
        let stem = parts.dropLast().joined(separator: ".")
        guard let tail = stem.split(whereSeparator: { "-._".contains($0) }).last, stem.count > tail.count else { return false }
        return tail.count >= 8 && tail.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) } && tail.contains { $0.isNumber }
    }

    static func mimeType(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html"
        case "js", "mjs": return "text/javascript"
        case "css": return "text/css"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        case "wasm": return "application/wasm"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "ttf": return "font/ttf"
        case "otf": return "font/otf"
        default: return "application/octet-stream"
        }
    }
}

/// Serves the bundled page's files, nothing else: host `page` only, no `..` or `.` segment, no path that leaves the folder
/// (a symlink included).
final class CanvasSchemeHandler: NSObject, WKURLSchemeHandler {
    private let directory: URL?
    /// `directory` is injectable for tests (a fixture page); the app uses the bundled folder.
    init(directory: URL? = CanvasResources.directory) { self.directory = directory }

    /// The file a URL names inside the folder, or nil (wrong scheme or host, traversal, outside the folder, a directory).
    static func resolve(_ url: URL, in dir: URL) -> URL? {
        guard url.scheme == CanvasResources.scheme, url.host == "page", url.user == nil, url.port == nil else { return nil }
        let rel = url.path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !rel.isEmpty, !rel.contains(where: { $0 == ".." || $0 == "." || $0.contains("\\") || $0.contains("\0") }) else { return nil }
        let root = dir.resolvingSymlinksInPath().standardizedFileURL
        let file = rel.reduce(dir) { $0.appending(path: $1) }.resolvingSymlinksInPath().standardizedFileURL
        guard file.path.hasPrefix(root.path + "/") else { return nil }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: file.path, isDirectory: &isDir), !isDir.boolValue else { return nil }
        return file
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, let dir = directory, let file = Self.resolve(url, in: dir), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let headers = ["Content-Type": CanvasResources.mimeType(file.pathExtension), "Content-Security-Policy": CanvasResources.csp,
                       "Content-Length": "\(data.count)", "Cache-Control": CanvasResources.cacheControl(forFile: file.lastPathComponent),
                       "X-Content-Type-Options": "nosniff"]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

/// Owns the page's web view for one canvas viewer and talks to it.
@MainActor
@Observable
final class CanvasBrowser: NSObject, WKNavigationDelegate, WKUIDelegate {
    let webView: WKWebView
    /// The page said `ready`: `load` can run.
    private(set) var ready = false
    /// The page failed to load (no bundle, a script error before ready, the web process died).
    var failure: String?
    @ObservationIgnored var onMessage: (@MainActor (CanvasMessage) -> Void)?
    /// What the page may send for the canvas it shows (a Figma page is bigger than a hand-made one); the model sets it on load.
    @ObservationIgnored var caps: CanvasMessage.Caps = .standard
    /// Called when the page is ready again after a reload (the model sends the scene again).
    @ObservationIgnored private var queued: [String] = []
    @ObservationIgnored private let handler: CanvasSchemeHandler
    @ObservationIgnored private let bridge: CanvasBridge
    @ObservationIgnored private let directory: URL?

    /// Built only when a canvas is opened (`CanvasViewerModel`): nothing at launch, no warm-up, no other web view loads the page.
    /// `persistent: false` (tests) uses a throwaway store instead of the canvas's own disk-backed one.
    init(directory: URL? = CanvasResources.directory, persistent: Bool = true) {
        let handler = CanvasSchemeHandler(directory: directory), bridge = CanvasBridge()
        self.handler = handler
        self.bridge = bridge
        self.directory = directory
        let c = WKWebViewConfiguration()
        // The canvas's own disk-backed store (CanvasResources.dataStoreID): the hashed wasm/js are cached across opens.
        c.websiteDataStore = persistent ? WKWebsiteDataStore(forIdentifier: CanvasResources.dataStoreID) : .nonPersistent()
        c.setURLSchemeHandler(handler, forURLScheme: CanvasResources.scheme)
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        c.userContentController = WKUserContentController()
        c.userContentController.add(bridge, name: "canvas")
        let page = CanvasPageWebView(frame: .zero, configuration: c)
        webView = page
        super.init()
        page.pageReady = { [weak self] in self?.ready ?? false }
        bridge.owner = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        if directory == nil {
            failure = "The canvas page is missing from this build."
        } else {
            webView.load(URLRequest(url: CanvasResources.entryURL))
        }
    }

    /// Stops the page talking back (WebKit holds the bridge strongly, the bridge only a weak owner): call when the viewer goes.
    func tearDown() {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "canvas")
        onMessage = nil
    }

    fileprivate func received(_ body: Any) {
        guard let m = CanvasMessage.parse(body, caps: caps) else {
            NSLog("[shephrd] canvas: dropped a malformed page message")
            return
        }
        if m == .ready {
            ready = true
            let q = queued
            queued = []
            for js in q { webView.evaluateJavaScript(js) }
        }
        onMessage?(m)
    }

    /// Runs `window.shephrdCanvas.<fn>(<args as JSON>)`, now or once the page is ready.
    private func call(_ fn: String, _ args: [any Encodable], replacing: String? = nil) {
        let enc = JSONEncoder()
        let parts = args.map { a -> String in (try? enc.encode(AnyEncodable(a))).map { String(decoding: $0, as: UTF8.self) } ?? "null" }
        let js = "window.shephrdCanvas && window.shephrdCanvas.\(fn)(\(parts.joined(separator: ",")))"
        if ready {
            webView.evaluateJavaScript(js)
        } else {
            // A newer call of the same kind replaces a queued one (the page only needs the last scene and theme).
            if let replacing { queued.removeAll { $0.contains("shephrdCanvas.\(replacing)(") } }
            queued.append(js)
        }
    }

    /// Replaces the page's scene; `version` becomes the base of its later saves.
    /// `figma`: the canvas has a Figma source, so what the user adds is theirs (`props.local`) even on a page with no node yet.
    func load(_ scene: CanvasScene, version: Int, figma: Bool = false) { call("load", [scene, version, ["figma": figma]], replacing: "load") }

    /// The host stored the last save: later saves carry `baseVersion = version`.
    func saved(version: Int) { call("saved", [version]) }

    func setTheme(dark: Bool) { call("setTheme", [dark ? "dark" : "light"], replacing: "setTheme") }

    /// Selects a node and brings it into view (the file panel, a chip).
    func reveal(_ nodeId: String) { call("reveal", [nodeId]) }

    /// The image for a Figma node the page asked for (`CanvasMessage.assets`).
    func provideAsset(hash: String, data: Data) {
        guard CanvasMessage.isAssetHash(hash) else { return }
        call("provideAsset", [hash, data.base64EncodedString()])
    }

    // MARK: Navigation: only the bundled page; a link the user clicks opens in the browser.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == CanvasResources.scheme && url.host == "page" { decisionHandler(.allow); return }
        if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        failure = error.localizedDescription
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ready = false
        failure = "The canvas stopped. Reload to try again."
    }

    func reload() {
        failure = nil
        ready = false
        queued = []
        webView.load(URLRequest(url: CanvasResources.entryURL))
    }
}

/// The script message handler (WebKit holds it strongly, so it holds the browser weakly).
private final class CanvasBridge: NSObject, WKScriptMessageHandler {
    weak var owner: CanvasBrowser?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = message.body
        MainActor.assumeIsolated { owner?.received(body) }
    }
}

private struct AnyEncodable: Encodable {
    let value: any Encodable
    init(_ value: any Encodable) { self.value = value }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}

struct CanvasWebView: NSViewRepresentable {
    let webView: WKWebView
    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
