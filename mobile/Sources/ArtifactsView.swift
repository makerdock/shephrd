import SwiftUI
import UIKit
import WebKit

// HTML artifacts on the phone: the project page's Artifacts segment, the chips under an agent reply that cites one, and
// the full-screen in-app browser (back/forward, reload, find, share the HTML). The sandbox is the Mac app's
// `Models/ArtifactWeb.swift`, compiled in here: each artifact loads from its own `shephrd-artifact://<id>/` origin through
// a native fetch that adds the device token, so the page never sees the token or the Mac.

/// The Artifacts segment: every artifact in the project, newest first, with who published it.
struct ArtifactsList: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String

    var body: some View {
        let list = store.artifacts[workspaceId] ?? []
        Group {
            if list.isEmpty {
                ContentUnavailableView {
                    Label("No artifacts yet", systemImage: "doc.richtext")
                } description: {
                    Text("Reports, plans, mockups and dashboards your agents publish show up here.")
                }
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(list) { a in
                            ArtifactRowView(artifact: a)
                            if a.id != list.last?.id { Rectangle().fill(Theme.line).frame(height: Theme.hairline).padding(.leading, 52) }
                        }
                    }
                    .card()
                    .padding(.horizontal, Theme.Space.margin)
                    .padding(.vertical, Theme.Space.s)
                }
            }
        }
        .refreshable { await store.loadArtifacts(workspaceId) }
    }
}

struct ArtifactRowView: View {
    @Environment(MobileStore.self) private var store
    let artifact: Artifact

    var body: some View {
        Button { store.viewingArtifact = artifact } label: {
            HStack(alignment: .top, spacing: Theme.Space.m) {
                Image(systemName: "doc.richtext")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Theme.accent)
                    .frame(width: 28, height: 28)
                    .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text(artifact.title).font(.body.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2).multilineTextAlignment(.leading)
                    Text(subtitle).font(.footnote).foregroundStyle(Theme.text2).lineLimit(2).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text3).padding(.top, 6)
            }
            .padding(.horizontal, Theme.Space.l)
            .padding(.vertical, Theme.Space.m)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var subtitle: String {
        var parts = [artifact.kindLabel]
        if let o = artifact.ownerName { parts.append(o) }
        parts.append(artifact.updatedDate.formatted(.relative(presentation: .named)))
        if let s = artifact.summary, !s.isEmpty { parts.append(s) }
        return parts.joined(separator: " · ")
    }
}

/// Chips for the artifacts a message cites (`art-…`), under the agent's reply. Unknown ids are left as text.
struct ArtifactChips: View {
    @Environment(MobileStore.self) private var store
    let text: String

    var body: some View {
        let found = Artifact.ids(in: text).compactMap { store.artifact($0) }
        if !found.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(found) { a in
                    Button { store.viewingArtifact = a } label: {
                        Label(a.title, systemImage: "doc.richtext")
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                            .padding(.horizontal, 12).padding(.vertical, 8)
                            .background(Theme.accentSoft, in: Capsule())
                            .foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the \(a.kindLabel.lowercased()) in the viewer")
                }
            }
        }
    }
}

// MARK: - Viewer

@MainActor
@Observable
final class PhoneArtifactBrowser: NSObject, WKNavigationDelegate, WKUIDelegate {
    let artifact: Artifact
    let webView: WKWebView
    private let handler: ArtifactSchemeHandler
    private let fetch: ArtifactSchemeHandler.Fetch
    var canGoBack = false
    var canGoForward = false
    var loading = false
    var failure: String?
    /// The entry page written to a temp file, for the share sheet.
    var exportFile: URL?
    @ObservationIgnored private var observers: [NSKeyValueObservation] = []

    init(artifact: Artifact, fetch: @escaping ArtifactSchemeHandler.Fetch) {
        self.artifact = artifact
        self.fetch = fetch
        handler = ArtifactSchemeHandler(artifactId: artifact.id, fetch: fetch)
        webView = WKWebView(frame: .zero, configuration: ArtifactWeb.configuration(handler: handler))
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isFindInteractionEnabled = true
        webView.backgroundColor = .clear
        webView.isOpaque = false
        observers = [
            webView.observe(\.canGoBack) { [weak self] w, _ in Task { @MainActor in self?.canGoBack = w.canGoBack } },
            webView.observe(\.canGoForward) { [weak self] w, _ in Task { @MainActor in self?.canGoForward = w.canGoForward } },
            webView.observe(\.isLoading) { [weak self] w, _ in Task { @MainActor in self?.loading = w.isLoading } },
        ]
        webView.load(URLRequest(url: ArtifactWeb.entryURL(artifact.id)))
        Task { await prepareExport() }
    }

    func reload() {
        failure = nil
        if webView.url == nil { webView.load(URLRequest(url: ArtifactWeb.entryURL(artifact.id))) } else { webView.reloadFromOrigin() }
    }

    func find() { webView.findInteraction?.presentFindNavigator(showingReplace: false) }

    /// Writes the entry page (as served: Markdown rendered, CSP meta tag in it) to a temp `.html` for the share sheet.
    private func prepareExport() async {
        guard let (data, response) = try? await fetch("artifacts/\(artifact.id)/"), (200..<300).contains(response.statusCode) else { return }
        let name = artifact.title.components(separatedBy: CharacterSet(charactersIn: "/:\\?%*|\"<>")).joined(separator: "-")
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(artifact.id, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent((name.isEmpty ? "artifact" : String(name.prefix(80))) + ".html")
        if (try? data.write(to: file)) != nil { exportFile = file }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        switch ArtifactWeb.decide(action.request.url, artifactId: artifact.id, isMainFrame: action.targetFrame?.isMainFrame ?? true,
                                  userClicked: action.navigationType == .linkActivated) {
        case .allow: decisionHandler(.allow)
        case .openExternally(let url):
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
        case .cancel: decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if case .openExternally(let url) = ArtifactWeb.decide(action.request.url, artifactId: artifact.id, isMainFrame: true,
                                                              userClicked: action.navigationType == .linkActivated) {
            UIApplication.shared.open(url)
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
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
        failure = error.localizedDescription
    }
}

/// The full-screen viewer.
struct PhoneArtifactViewer: View {
    @Environment(\.dismiss) private var dismiss
    @State private var browser: PhoneArtifactBrowser

    init(artifact: Artifact, fetch: @escaping ArtifactSchemeHandler.Fetch) {
        _browser = State(initialValue: PhoneArtifactBrowser(artifact: artifact, fetch: fetch))
    }

    var body: some View {
        NavigationStack {
            ZStack {
                PhoneWebView(webView: browser.webView).ignoresSafeArea(edges: .bottom)
                if let f = browser.failure {
                    ContentUnavailableView {
                        Label("Couldn't load it", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text(f)
                    } actions: {
                        Button("Try again") { browser.reload() }
                    }
                    .background(Theme.bg)
                }
            }
            .background(Theme.bg)
            .navigationTitle(browser.artifact.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Theme.bg, for: .navigationBar, .bottomBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    if let file = browser.exportFile {
                        ShareLink(item: file) { Image(systemName: "square.and.arrow.up") }.accessibilityLabel("Share HTML")
                    }
                }
                ToolbarItemGroup(placement: .bottomBar) {
                    Button { browser.webView.goBack() } label: { Image(systemName: "chevron.left") }
                        .disabled(!browser.canGoBack).accessibilityLabel("Back")
                    Spacer()
                    Button { browser.webView.goForward() } label: { Image(systemName: "chevron.right") }
                        .disabled(!browser.canGoForward).accessibilityLabel("Forward")
                    Spacer()
                    Button { browser.find() } label: { Image(systemName: "magnifyingglass") }.accessibilityLabel("Find in page")
                    Spacer()
                    Button { if browser.loading { browser.webView.stopLoading() } else { browser.reload() } } label: {
                        Image(systemName: browser.loading ? "xmark" : "arrow.clockwise")
                    }
                    .accessibilityLabel(browser.loading ? "Stop" : "Reload")
                }
            }
        }
    }
}

struct PhoneWebView: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// Presents the viewer for `store.viewingArtifact` (rows and chat chips set it).
struct ArtifactViewerPresenter: ViewModifier {
    @Environment(MobileStore.self) private var store

    func body(content: Content) -> some View {
        @Bindable var store = store
        content.fullScreenCover(item: $store.viewingArtifact) { a in
            if let fetch = store.artifactFetch() {
                PhoneArtifactViewer(artifact: a, fetch: fetch).id(a.id)
            }
        }
    }
}
