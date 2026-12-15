import Foundation
import WebKit

// The in-app browser's sandbox, shared by the Mac app and the iPhone app (mobile/project.yml compiles this file too, so it
// imports only Foundation and WebKit). Each viewer loads one artifact from its own origin, `shephrd-artifact://<id>/`,
// through `ArtifactSchemeHandler`, which fetches the bytes natively (the Mac from localhost, the phone over the pinned LAN
// connection with its device token). So the page never sees the API's origin, a token, or a cookie:
//
// - the web view has a non-persistent data store and at most one script message handler, `shephrd` (ArtifactBridge.swift:
//   a plan page's Approve / Request changes, a strict allowlist; no other way into the app);
// - the handler answers only for its own artifact id, and passes the server's CSP through (no network, no forms);
// - `ArtifactWeb.decide` keeps navigation inside the artifact: a link to another site opens in the system browser,
//   anything else (a script redirect, a `data:` page) is cancelled.

enum ArtifactWeb {
    static let scheme = "shephrd-artifact"

    /// `shephrd-artifact://<id>/`, the viewer's start page.
    static func entryURL(_ id: String) -> URL { URL(string: "\(scheme)://\(id)/")! }

    /// The server path a viewer URL stands for: `shephrd-artifact://<id>/img/a.png` → `artifacts/<id>/img/a.png`
    /// (relative to the API base, still percent-encoded). Nil for anything that isn't this scheme.
    static func serverPath(for url: URL) -> (id: String, path: String)? {
        guard url.scheme == scheme, let id = url.host, Artifact.idPattern.firstMatch(in: id, range: NSRange(location: 0, length: (id as NSString).length)) != nil
        else { return nil }
        var rest = url.path(percentEncoded: true)
        if rest.isEmpty { rest = "/" }
        return (id, "artifacts/\(id)\(rest)")
    }

    enum Decision: Equatable {
        case allow
        /// A link the user followed to another site: hand it to the system browser.
        case openExternally(URL)
        case cancel
    }

    /// The navigation rule. `userClicked` is true for `.linkActivated` (and a `target=_blank` link's new-window request).
    static func decide(_ url: URL?, artifactId: String, isMainFrame: Bool, userClicked: Bool) -> Decision {
        guard let url, let s = url.scheme?.lowercased() else { return .cancel }
        if s == scheme { return url.host == artifactId ? .allow : .cancel }
        if s == "about" { return url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc" ? .allow : .cancel }
        if ["http", "https", "mailto"].contains(s) { return userClicked ? .openExternally(url) : .cancel }
        return .cancel
    }

    /// A web view configuration for one artifact: its scheme handler, nothing persisted, and the plan bridge when given one.
    @MainActor
    static func configuration(handler: ArtifactSchemeHandler, bridge: ArtifactBridgeHost? = nil) -> WKWebViewConfiguration {
        let c = WKWebViewConfiguration()
        c.websiteDataStore = .nonPersistent()
        c.setURLSchemeHandler(handler, forURLScheme: scheme)
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        c.defaultWebpagePreferences.allowsContentJavaScript = true
        c.userContentController = WKUserContentController()
        if let bridge { c.userContentController.add(bridge, name: ArtifactBridge.handlerName) }
        return c
    }

    /// Response headers passed on to WebKit: content type and the security headers, never cookies.
    static let forwardedHeaders: Set<String> = [
        "content-type", "content-security-policy", "x-content-type-options", "referrer-policy", "permissions-policy", "cache-control",
    ]
}

/// Serves one artifact's files to its web view from the Shephrd server. `fetch` gets a server path (see
/// `ArtifactWeb.serverPath`) and returns the bytes and the server's response; the platform supplies it.
final class ArtifactSchemeHandler: NSObject, WKURLSchemeHandler {
    typealias Fetch = @Sendable (_ path: String) async throws -> (Data, HTTPURLResponse)

    let artifactId: String
    private let fetch: Fetch
    /// Tasks WebKit stopped: never answered after that (WebKit raises if you do).
    private var stopped = Set<ObjectIdentifier>()

    init(artifactId: String, fetch: @escaping Fetch) {
        self.artifactId = artifactId
        self.fetch = fetch
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let key = ObjectIdentifier(task)
        guard let url = task.request.url, let target = ArtifactWeb.serverPath(for: url), target.id == artifactId else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let fetch = self.fetch
        Task { @MainActor [weak self] in
            do {
                let (data, upstream) = try await fetch(target.path)
                guard let self, !self.stopped.contains(key) else { return }
                var headers: [String: String] = [:]
                for (k, v) in upstream.allHeaderFields {
                    guard let name = k as? String, let value = v as? String, ArtifactWeb.forwardedHeaders.contains(name.lowercased()) else { continue }
                    headers[name] = value
                }
                let response = HTTPURLResponse(url: url, statusCode: upstream.statusCode, httpVersion: "HTTP/1.1", headerFields: headers)!
                task.didReceive(response)
                task.didReceive(data)
                task.didFinish()
                self.stopped.remove(key)
            } catch {
                guard let self, !self.stopped.contains(key) else { return }
                task.didFailWithError(error)
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        stopped.insert(ObjectIdentifier(task))
    }
}
