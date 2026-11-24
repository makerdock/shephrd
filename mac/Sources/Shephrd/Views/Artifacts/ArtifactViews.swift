import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

// HTML artifacts on the Mac: the Project column's "Artifacts" section, and the in-app browser sheet (back/forward,
// reload, find in page, save the HTML, open it in Safari). The sandbox itself is `Models/ArtifactWeb.swift`.

/// The right column's list of a Project's artifacts, newest first. Hidden when it has none.
struct ArtifactsSection: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator

    var body: some View {
        let list = store.artifacts(for: orchestrator)
        Group {
            if !list.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("Artifacts").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                        Text("\(list.count)").font(Theme.font(13)).foregroundStyle(Theme.text)
                        Spacer()
                    }
                    .padding(.top, 52)
                    .padding(.bottom, 14)
                    Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    ForEach(list) { a in
                        ArtifactRow(artifact: a)
                        Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    }
                }
            }
        }
        .task(id: orchestrator.workspaceId) { await store.loadArtifacts(orchestrator.workspaceId) }
    }
}

struct ArtifactRow: View {
    @Environment(AppStore.self) private var store
    var artifact: Artifact
    @State private var hover = false

    var body: some View {
        Button { store.viewingArtifact = artifact } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: ArtifactGlyph.symbol)
                    .font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.accent).frame(width: 16).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(artifact.title).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Text(subtitle).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "arrow.up.forward.square").font(.system(size: 11)).foregroundStyle(hover ? Theme.textStrong : Theme.textFaint).padding(.top, 3)
            }
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(artifact.summary ?? artifact.title)
    }

    private var subtitle: String {
        var parts = [artifact.kindLabel, artifact.updatedDate.formatted(.relative(presentation: .named))]
        if artifact.version > 1 { parts.append("v\(artifact.version)") }
        if let s = artifact.summary, !s.isEmpty { parts.append(s) }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Viewer

/// Drives the web view from the toolbar: navigation state, find, reload.
@MainActor
@Observable
final class ArtifactBrowser: NSObject, WKNavigationDelegate, WKUIDelegate {
    let artifact: Artifact
    let webView: WKWebView
    private let handler: ArtifactSchemeHandler
    var canGoBack = false
    var canGoForward = false
    var loading = false
    var pageTitle: String?
    var failure: String?
    var findText = ""
    var findMissed = false
    @ObservationIgnored private var observers: [NSKeyValueObservation] = []

    init(artifact: Artifact, api: APIClient) {
        self.artifact = artifact
        handler = ArtifactSchemeHandler(artifactId: artifact.id, fetch: AppStore.artifactFetch(api: api))
        webView = WKWebView(frame: .zero, configuration: ArtifactWeb.configuration(handler: handler))
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        observers = [
            webView.observe(\.canGoBack) { [weak self] w, _ in Task { @MainActor in self?.canGoBack = w.canGoBack } },
            webView.observe(\.canGoForward) { [weak self] w, _ in Task { @MainActor in self?.canGoForward = w.canGoForward } },
            webView.observe(\.isLoading) { [weak self] w, _ in Task { @MainActor in self?.loading = w.isLoading } },
            webView.observe(\.title) { [weak self] w, _ in Task { @MainActor in self?.pageTitle = w.title } },
        ]
        webView.load(URLRequest(url: ArtifactWeb.entryURL(artifact.id)))
    }

    func reload() {
        failure = nil
        if webView.url == nil { webView.load(URLRequest(url: ArtifactWeb.entryURL(artifact.id))) } else { webView.reloadFromOrigin() }
    }

    func find(backwards: Bool = false) {
        guard !findText.isEmpty else { findMissed = false; return }
        let c = WKFindConfiguration()
        c.backwards = backwards
        c.wraps = true
        c.caseSensitive = false
        webView.find(findText, configuration: c) { [weak self] r in Task { @MainActor in self?.findMissed = !r.matchFound } }
    }

    // MARK: WKNavigationDelegate / WKUIDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        switch ArtifactWeb.decide(action.request.url, artifactId: artifact.id, isMainFrame: action.targetFrame?.isMainFrame ?? true,
                                  userClicked: action.navigationType == .linkActivated) {
        case .allow: decisionHandler(.allow)
        case .openExternally(let url):
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
        case .cancel: decisionHandler(.cancel)
        }
    }

    /// `target=_blank` / `window.open`: never a second web view; a clicked link to another site opens in the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if case .openExternally(let url) = ArtifactWeb.decide(action.request.url, artifactId: artifact.id, isMainFrame: true,
                                                              userClicked: action.navigationType == .linkActivated) {
            NSWorkspace.shared.open(url)
        } else if action.request.url?.host == artifact.id {
            webView.load(action.request)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { failed(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { failed(error) }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { failure = nil }

    private func failed(_ error: any Error) {
        let ns = error as NSError
        // A cancelled navigation (ours, from the policy above) isn't a failure.
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
        failure = error.localizedDescription
    }
}

/// The in-app browser sheet for one artifact.
struct ArtifactViewer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var browser: ArtifactBrowser
    @State private var showFind = false
    @FocusState private var findFocused: Bool

    init(artifact: Artifact, api: APIClient) {
        _browser = State(initialValue: ArtifactBrowser(artifact: artifact, api: api))
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            if showFind { findBar }
            Rectangle().fill(Theme.line).frame(height: 1)
            ZStack {
                ArtifactWebView(webView: browser.webView)
                if let f = browser.failure {
                    VStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle").font(.system(size: 22)).foregroundStyle(Theme.warning)
                        Text("Couldn't load this artifact").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                        Text(f).font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
                        Button("Try again") { browser.reload() }
                    }
                    .padding(28)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.radiusLg))
                }
            }
        }
        .frame(minWidth: 760, idealWidth: 1100, minHeight: 520, idealHeight: 800)
        .background(Theme.surface)
    }

    private var toolbar: some View {
        let a = browser.artifact
        return HStack(spacing: 6) {
            iconButton("chevron.left", "Back", enabled: browser.canGoBack) { browser.webView.goBack() }
                .keyboardShortcut("[", modifiers: .command)
            iconButton("chevron.right", "Forward", enabled: browser.canGoForward) { browser.webView.goForward() }
                .keyboardShortcut("]", modifiers: .command)
            iconButton(browser.loading ? "xmark" : "arrow.clockwise", browser.loading ? "Stop" : "Reload") {
                if browser.loading { browser.webView.stopLoading() } else { browser.reload() }
            }
            .keyboardShortcut("r", modifiers: .command)
            VStack(alignment: .leading, spacing: 1) {
                Text(a.title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text([a.kindLabel, a.ownerName, a.version > 1 ? "v\(a.version)" : nil].compactMap { $0 }.joined(separator: " · "))
                    .font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
            }
            .padding(.leading, 8)
            Spacer()
            iconButton("magnifyingglass", "Find in page (⌘F)") {
                showFind.toggle()
                findFocused = showFind
            }
            .keyboardShortcut("f", modifiers: .command)
            iconButton("square.and.arrow.down", "Save HTML…") { save() }
                .keyboardShortcut("s", modifiers: .command)
            // A browser can't send a remote server's bearer token (it would get a 401), so only for This Mac.
            if !store.isRemote { iconButton("safari", "Open in Safari") { openInBrowser() } }
            Button("Done") { dismiss() }
                .keyboardShortcut(.cancelAction)
                .padding(.leading, 6)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var findBar: some View {
        @Bindable var b = browser
        return HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(Theme.textFaint)
            TextField("Find in page", text: $b.findText)
                .textFieldStyle(.plain)
                .focused($findFocused)
                .onSubmit { browser.find() }
                .onChange(of: browser.findText) { browser.find() }
            if browser.findMissed && !browser.findText.isEmpty {
                Text("Not found").font(Theme.font(12)).foregroundStyle(Theme.warning)
            }
            iconButton("chevron.up", "Previous") { browser.find(backwards: true) }
            iconButton("chevron.down", "Next") { browser.find() }
                .keyboardShortcut("g", modifiers: .command)
            iconButton("xmark", "Close find") { showFind = false; browser.findText = "" }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .background(Theme.canvas)
    }

    private func iconButton(_ symbol: String, _ help: String, enabled: Bool = true, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 12, weight: .semibold)).frame(width: 26, height: 24)
                .foregroundStyle(enabled ? Theme.textStrong : Theme.iconFaint)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .help(help)
    }

    /// Saves the entry page as served (Markdown already rendered, the CSP meta tag in it).
    private func save() {
        let a = browser.artifact
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.html]
        panel.nameFieldStringValue = Self.fileName(a.title) + ".html"
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        Task {
            do {
                let (data, response) = try await AppStore.artifactFetch(api: store.api)("artifacts/\(a.id)/")
                guard (200..<300).contains(response.statusCode) else { throw URLError(.badServerResponse) }
                try data.write(to: dest)
                store.toast = "Saved \(dest.lastPathComponent)"
            } catch {
                store.toast = "Couldn't save: \(error.localizedDescription)"
            }
        }
    }

    /// Safari when it's installed, else the default browser. The server serves it there under the same CSP and sandbox.
    private func openInBrowser() {
        guard let url = store.artifactBrowserURL(browser.artifact) else { return }
        if let safari = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Safari") {
            NSWorkspace.shared.open([url], withApplicationAt: safari, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    static func fileName(_ title: String) -> String {
        let cleaned = title.components(separatedBy: CharacterSet(charactersIn: "/:\\?%*|\"<>")).joined(separator: "-").trimmingCharacters(in: .whitespaces)
        return cleaned.isEmpty ? "artifact" : String(cleaned.prefix(80))
    }
}

struct ArtifactWebView: NSViewRepresentable {
    let webView: WKWebView
    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
