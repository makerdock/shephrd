import SwiftUI
import UIKit
import WebKit

// HTML artifacts on the phone: the project page's Artifacts segment, the chips under an agent reply that cites one, and
// the full-screen in-app browser (its suggested quick actions in the bottom bar; back/forward, reload, find and share
// the HTML in the bar's ⋯ menu). The sandbox is the Mac app's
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
                .motionTransition(Motion.pageSwap)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(list) { a in
                            ArtifactRowView(artifact: a).motionTransition(Motion.item)
                            if a.id != list.last?.id { Rectangle().fill(Theme.line).frame(height: Theme.hairline).padding(.leading, 52) }
                        }
                    }
                    .card()
                    .padding(.horizontal, Theme.Space.margin)
                    .padding(.vertical, Theme.Space.s)
                }
                .motionTransition(Motion.pageSwap)
            }
        }
        // The first artifact arrives, a new version moves to the top, a pull-to-refresh lands.
        .motion(value: list.map(\.id))
        .refreshable { await store.loadArtifacts(workspaceId) }
    }
}

struct ArtifactRowView: View {
    @Environment(MobileStore.self) private var store
    let artifact: Artifact

    var body: some View {
        Button { Task { await store.openArtifact(artifact.id, workspaceId: artifact.workspaceId) } } label: {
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
                    Button { Task { await store.openArtifact(a.id, workspaceId: a.workspaceId) } } label: {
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
    /// The native yes a plan page's decision waits for (`PhoneArtifactDecisionSheet`).
    let confirmer: ArtifactDecisionConfirmer
    var canGoBack = false
    var canGoForward = false
    var loading = false
    var failure: String?
    /// The entry page written to a temp file, for the share sheet.
    var exportFile: URL?
    @ObservationIgnored private var observers: [NSKeyValueObservation] = []

    init(artifact: Artifact, fetch: @escaping ArtifactSchemeHandler.Fetch, decisions: ArtifactBridgeHost.Backend?) {
        self.artifact = artifact
        self.fetch = fetch
        handler = ArtifactSchemeHandler(artifactId: artifact.id, fetch: fetch)
        // A plan page's Approve / Request changes through the paired Mac (docs/API.md "Artifact bridge").
        let confirmer = ArtifactDecisionConfirmer()
        self.confirmer = confirmer
        let bridge = decisions.map { backend in
            ArtifactBridgeHost(artifactId: artifact.id, version: artifact.version, platform: "ios", backend: backend,
                               confirm: { await confirmer.ask($0) })
        }
        webView = WKWebView(frame: .zero, configuration: ArtifactWeb.configuration(handler: handler, bridge: bridge))
        bridge?.webView = webView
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

/// The full-screen viewer. The bottom bar shows the artifact's suggested quick actions; back, forward, find, reload and
/// share sit in its ⋯ menu.
struct PhoneArtifactViewer: View {
    @Environment(\.dismiss) private var dismiss
    @State private var browser: PhoneArtifactBrowser

    init(artifact: Artifact, fetch: @escaping ArtifactSchemeHandler.Fetch, decisions: ArtifactBridgeHost.Backend?) {
        _browser = State(initialValue: PhoneArtifactBrowser(artifact: artifact, fetch: fetch, decisions: decisions))
    }

    var body: some View {
        NavigationStack {
            ZStack {
                PhoneWebView(webView: browser.webView)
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
            .safeAreaInset(edge: .bottom, spacing: 0) {
                PhoneArtifactActionBar(artifact: browser.artifact) { moreMenu }
            }
            .background(Theme.bg)
            .navigationTitle(browser.artifact.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Theme.bg, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("Done") { dismiss() } }
            }
        }
        // A hardware keyboard: the ⋯ menu's actions (as the Mac's artifact viewer binds them), and esc closes.
        .escapeDismisses([
            KeyBinding(.back, enabled: browser.canGoBack) { browser.webView.goBack() },
            KeyBinding(.forward, enabled: browser.canGoForward) { browser.webView.goForward() },
            KeyBinding(.reload) { browser.reload() },
            KeyBinding(.find) { browser.find() },
        ])
        .sheet(item: Binding(get: { browser.confirmer.asking }, set: { if $0 == nil { browser.confirmer.cancel() } })) { prompt in
            PhoneArtifactDecisionSheet(prompt: prompt) { browser.confirmer.answer(prompt.id, $0) }
                .presentationBackground(Theme.sheet)
                .presentationDetents([.medium, .large])
        }
        .onDisappear { browser.confirmer.cancel() }
    }

    private var moreMenu: some View {
        Menu {
            Button { browser.webView.goBack() } label: { Label("Back", systemImage: "chevron.left") }
                .disabled(!browser.canGoBack)
            Button { browser.webView.goForward() } label: { Label("Forward", systemImage: "chevron.right") }
                .disabled(!browser.canGoForward)
            Button { if browser.loading { browser.webView.stopLoading() } else { browser.reload() } } label: {
                Label(browser.loading ? "Stop" : "Reload", systemImage: browser.loading ? "xmark" : "arrow.clockwise")
            }
            Divider()
            Button { browser.find() } label: { Label("Find in Page", systemImage: "magnifyingglass") }
            if let file = browser.exportFile {
                ShareLink(item: file) { Label("Share HTML", systemImage: "square.and.arrow.up") }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .foregroundStyle(Theme.text)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("More")
    }
}

/// Confirms a plan page's Approve / Request changes (the Mac's `ArtifactDecisionSheet`). The page's script can post a
/// decision by itself, so this sheet is what makes it the user's: the server's plan title, the choice and everything that
/// will be sent. Swiping it away cancels. A note longer than the sheet has to be scrolled to its end before the confirm
/// button works (`ReadToEnd`, the Mac's).
struct PhoneArtifactDecisionSheet: View {
    var prompt: ArtifactDecisionPrompt
    var answer: (Bool) -> Void
    @State private var readToEnd = false
    private var canConfirm: Bool { prompt.note.isEmpty || readToEnd }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.l) {
            Text(prompt.question).font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
            ReadToEnd(reached: $readToEnd) {
                VStack(alignment: .leading, spacing: Theme.Space.m) {
                    Text(verbatim: prompt.title).font(.body.weight(.medium)).foregroundStyle(Theme.text)
                    if prompt.note.isEmpty {
                        Text("No note goes with it.").font(.subheadline).foregroundStyle(Theme.text2)
                    } else {
                        Text("Sent as your words (\(prompt.length) characters)").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text2)
                        Text(verbatim: prompt.note).font(.subheadline).foregroundStyle(Theme.text).textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            VStack(spacing: Theme.Space.s) {
                Button(prompt.confirmLabel) { answer(true) }.buttonStyle(PrimaryButtonStyle())
                    .disabled(!canConfirm)
                    .accessibilityHint(canConfirm ? "" : "Read to the end of the note first")
                Button { answer(false) } label: {
                    Text("Cancel").font(.headline).foregroundStyle(Theme.text)
                        .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(Theme.Space.xl)
        .onDisappear { answer(false) }
    }
}

/// The viewer's bottom bar: the artifact's 2–4 suggested actions as capsules (scrolling sideways when they don't fit),
/// then the ⋯ menu. A tap sends the action's prompt to the artifact's owner, through the Mac; the bar says where it went.
struct PhoneArtifactActionBar<More: View>: View {
    @Environment(MobileStore.self) private var store
    let artifact: Artifact
    @ViewBuilder var more: () -> More
    @State private var actions: [ArtifactAction]? = nil
    @State private var sending: Int? = nil
    @State private var sent: Int? = nil
    @State private var note: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(Theme.line).frame(height: Theme.hairline)
            if let note {
                Text(note).font(.footnote).foregroundStyle(Theme.text2).lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Theme.Space.margin).padding(.top, 8)
                    .motionTransition(Motion.item)
            }
            HStack(spacing: 4) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if let actions {
                            ForEach(Array(actions.enumerated()), id: \.offset) { i, a in button(a, index: i).motionTransition(Motion.item) }
                        } else {
                            ProgressView().controlSize(.small).accessibilityLabel("Suggesting actions").motionTransition(Motion.item)
                        }
                    }
                    // The suggested actions replace the spinner.
                    .motion(value: actions == nil)
                    .padding(.leading, Theme.Space.margin)
                    .padding(.vertical, 8)
                }
                more()
            }
            .padding(.trailing, 6)
        }
        .background(Theme.bg)
        .task(id: "\(artifact.id)@\(artifact.version)") {
            actions = nil
            sent = nil
            note = nil
            actions = await store.artifactActions(artifact)
        }
    }

    private func button(_ a: ArtifactAction, index i: Int) -> some View {
        Button {
            guard sending == nil else { return }
            sending = i
            Task {
                do {
                    let name = try await store.runArtifactAction(artifact, index: i)
                    sent = i
                    withAnimation(Motion.standard) { note = "Sent “\(a.label)” to \(name)" }
                } catch {
                    withAnimation(Motion.standard) { note = "Couldn't send: \(error.localizedDescription)" }
                }
                sending = nil
            }
        } label: {
            HStack(spacing: 6) {
                if sending == i { ProgressView().controlSize(.mini) }
                else if sent == i { Image(systemName: "checkmark").font(.caption.weight(.bold)) }
                Text(a.label).lineLimit(1)
            }
        }
        .buttonStyle(CapsuleButtonStyle(filled: i == 0, height: 34))
        .disabled(sending != nil)
        .accessibilityHint(a.prompt)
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
                PhoneArtifactViewer(artifact: a, fetch: fetch, decisions: store.artifactDecisions(a.id)).id(a.id)
            }
        }
    }
}
