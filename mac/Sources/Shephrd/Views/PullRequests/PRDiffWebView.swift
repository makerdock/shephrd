import AppKit
import SwiftUI
import WebKit

/// The PR viewer's "Files changed": the bundled @pierre/diffs page (`Resources/PRDiff`, built from `mac/web/pr-diff`) in a
/// WKWebView. The page is served from its own scheme (`shephrd-prdiff://page/…`) by `PRDiffSchemeHandler`, which reads only
/// the bundled folder and adds a CSP with no network; navigation never leaves it (a clicked link opens in the browser).
///
/// Swift → page: `render`, `update`, `setTheme`, `draftDone` / `replyDone` / `resolveDone` (JSON through
/// `evaluateJavaScript`). Page → Swift: `PRDiffMessage` through the `prDiff` script message handler.
enum PRDiffResources {
    static let scheme = "shephrd-prdiff"
    static let entryURL = URL(string: "\(scheme)://page/index.html")!

    /// The bundled page's folder: `Shephrd.app/Contents/Resources/PRDiff` (scripts/bundle.sh copies it), else SwiftPM's
    /// resource bundle (`swift run`, `swift test`).
    static let directory: URL? = {
        if let r = Bundle.main.resourceURL?.appending(path: "PRDiff"), FileManager.default.fileExists(atPath: r.appending(path: "index.html").path) { return r }
        #if SWIFT_PACKAGE
        if let r = Bundle.module.url(forResource: "PRDiff", withExtension: nil) { return r }
        #endif
        return nil
    }()

    static let csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:"

    static func mimeType(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html"
        case "js": return "text/javascript"
        case "css": return "text/css"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        default: return "application/octet-stream"
        }
    }
}

/// Serves the bundled page's files, nothing else (no `..`, no other host).
final class PRDiffSchemeHandler: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, url.host == "page", let dir = PRDiffResources.directory else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let rel = url.path.split(separator: "/").map(String.init)
        guard !rel.isEmpty, !rel.contains(".."), !rel.contains(".") else { task.didFailWithError(URLError(.fileDoesNotExist)); return }
        let file = rel.reduce(dir) { $0.appending(path: $1) }
        guard file.standardizedFileURL.path.hasPrefix(dir.standardizedFileURL.path), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let headers = ["Content-Type": PRDiffResources.mimeType(file.pathExtension), "Content-Security-Policy": PRDiffResources.csp,
                       "Cache-Control": "no-store"]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

/// What the page asks of the app.
enum PRDiffMessage: Equatable {
    case ready
    /// A line comment from a comment box. `mode`: `single` posts it now, `review` adds it to the pending review.
    case comment(key: String, comment: PrLineComment, mode: String)
    case reply(threadId: String, commentId: Int, body: String)
    case resolve(threadId: String, resolve: Bool)
    case removePending(index: Int)
    case open(URL)
    case diffStyle(String)
    case error(String)

    /// Parses the page's `{type, …}` message; nil for anything malformed.
    static func parse(_ body: Any) -> PRDiffMessage? {
        guard let m = body as? [String: Any], let type = m["type"] as? String else { return nil }
        func int(_ k: String) -> Int? { (m[k] as? NSNumber)?.intValue }
        func str(_ k: String) -> String? { m[k] as? String }
        switch type {
        case "ready": return .ready
        case "comment":
            guard let key = str("key"), let path = str("path"), let line = int("line"), let body = str("body"),
                  !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let side = str("side") == "LEFT" ? "LEFT" : "RIGHT"
            let start = int("startLine")
            return .comment(key: key, comment: PrLineComment(path: path, line: line, side: side, startLine: start,
                                                             startSide: start == nil ? nil : (str("startSide") == "LEFT" ? "LEFT" : "RIGHT"), body: body),
                            mode: str("mode") == "review" ? "review" : "single")
        case "reply":
            guard let t = str("threadId"), let c = int("commentId"), let body = str("body") else { return nil }
            return .reply(threadId: t, commentId: c, body: body)
        case "resolve":
            guard let t = str("threadId") else { return nil }
            return .resolve(threadId: t, resolve: (m["resolve"] as? Bool) ?? true)
        case "removePending":
            return int("index").map { .removePending(index: $0) }
        case "open":
            guard let s = str("url"), let u = URL(string: s), ["http", "https"].contains(u.scheme?.lowercased() ?? "") else { return nil }
            return .open(u)
        case "diffStyle":
            return .diffStyle(str("style") == "unified" ? "unified" : "split")
        case "error":
            return .error(str("message") ?? "")
        default: return nil
        }
    }
}

/// What `render` hands the page (encoded to JSON).
struct PRDiffPayload: Encodable {
    struct File: Encodable {
        var path: String
        var previousPath: String?
        var status: String
        var additions: Int
        var deletions: Int
        var patch: String?
        var binary: Bool
        var tooLarge: Bool
        var url: String?
    }
    var prUrl: String
    var files: [File]
    var threads: [PrThread]
    var pending: [PrLineComment]
    var rawDiff: String?
    var diffStyle: String
    var theme: String

    init(detail: PullRequestDetail, pending: [PrLineComment], rawDiff: String?, diffStyle: String, dark: Bool) {
        prUrl = detail.url
        files = detail.files.map {
            File(path: $0.path, previousPath: $0.previousPath, status: $0.status, additions: $0.additions, deletions: $0.deletions, patch: $0.patch,
                 binary: $0.binary, tooLarge: $0.tooLarge, url: "\(detail.url)/files")
        }
        threads = detail.threads
        self.pending = pending
        self.rawDiff = rawDiff
        self.diffStyle = diffStyle
        theme = dark ? "dark" : "light"
    }
}

/// Owns the page's web view for one PR viewer and talks to it.
@MainActor
@Observable
final class PRDiffBrowser: NSObject, WKNavigationDelegate, WKUIDelegate {
    let webView: WKWebView
    /// The page said `ready`: `render` can run.
    private(set) var ready = false
    /// The page failed to load (no bundle, a script error before ready).
    var failure: String?
    @ObservationIgnored var onMessage: (@MainActor (PRDiffMessage) -> Void)?
    @ObservationIgnored private var queued: [String] = []
    @ObservationIgnored private let handler: PRDiffSchemeHandler
    @ObservationIgnored private let bridge: PRDiffBridge

    override init() {
        let handler = PRDiffSchemeHandler(), bridge = PRDiffBridge()
        self.handler = handler
        self.bridge = bridge
        let c = WKWebViewConfiguration()
        c.websiteDataStore = .nonPersistent()
        c.setURLSchemeHandler(handler, forURLScheme: PRDiffResources.scheme)
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        c.userContentController = WKUserContentController()
        c.userContentController.add(bridge, name: "prDiff")
        webView = WKWebView(frame: .zero, configuration: c)
        super.init()
        bridge.owner = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        if PRDiffResources.directory == nil {
            failure = "The diff viewer's files are missing from this build."
        } else {
            webView.load(URLRequest(url: PRDiffResources.entryURL))
        }
    }

    /// Stops the page talking back (the handler holds the bridge, the bridge only a weak owner): call when the viewer goes.
    func tearDown() {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "prDiff")
        onMessage = nil
    }

    fileprivate func received(_ body: Any) {
        guard let m = PRDiffMessage.parse(body) else { return }
        if m == .ready {
            ready = true
            let q = queued
            queued = []
            // A queue with a render in it is what the page was waiting for: run it. Anything else (a reload after the
            // page died, with only updates or draftDone queued for a page that no longer exists) is dropped, and the
            // model is told the page is ready so it renders in full.
            if q.contains(where: { $0.contains("prDiff.render(") }) {
                for js in q { webView.evaluateJavaScript(js) }
                return
            }
        }
        onMessage?(m)
    }

    /// Runs `window.prDiff.<fn>(<args as JSON>)`, now or once the page is ready.
    func call(_ fn: String, _ args: [any Encodable]) {
        let enc = JSONEncoder()
        let parts = args.map { a -> String in (try? enc.encode(AnyEncodableBox(a))).map { String(decoding: $0, as: UTF8.self) } ?? "null" }
        let js = "window.prDiff && window.prDiff.\(fn)(\(parts.joined(separator: ",")))"
        if ready { webView.evaluateJavaScript(js) } else { queued.append(js) }
    }

    func render(_ payload: PRDiffPayload) {
        // A new render replaces whatever was queued before it.
        queued.removeAll { $0.contains("prDiff.render(") || $0.contains("prDiff.update(") }
        call("render", [payload])
    }

    func update(threads: [PrThread], pending: [PrLineComment]) {
        struct U: Encodable { var threads: [PrThread]; var pending: [PrLineComment] }
        call("update", [U(threads: threads, pending: pending)])
    }

    func setTheme(dark: Bool) { call("setTheme", [dark ? "dark" : "light"]) }

    /// The JavaScript `stats()` (files, drawn, annotations on screen), for tests and renders.
    func stats() async -> [String: Int] {
        (try? await webView.evaluateJavaScript("window.prDiff ? window.prDiff.stats() : null") as? [String: Int]) ?? [:]
    }

    // MARK: Navigation: only the bundled page; a link the user clicks opens in the browser.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == PRDiffResources.scheme && url.host == "page" { decisionHandler(.allow); return }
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
        failure = "The diff viewer stopped. Reload to try again."
    }

    func reload() {
        failure = nil
        ready = false
        queued = []
        webView.load(URLRequest(url: PRDiffResources.entryURL))
    }
}

/// The script message handler (WebKit holds it strongly, so it holds the browser weakly).
private final class PRDiffBridge: NSObject, WKScriptMessageHandler {
    weak var owner: PRDiffBrowser?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = message.body
        MainActor.assumeIsolated { owner?.received(body) }
    }
}

private struct AnyEncodableBox: Encodable {
    let value: any Encodable
    init(_ value: any Encodable) { self.value = value }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}

struct PRDiffWebView: NSViewRepresentable {
    let webView: WKWebView
    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
