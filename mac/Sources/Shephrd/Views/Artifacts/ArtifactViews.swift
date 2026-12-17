import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

// HTML artifacts on the Mac: the Project column's "Artifacts" section, and the in-app browser sheet (the artifact's
// suggested quick actions, then a ⋯ menu with back/forward, reload, find in page, save the HTML, open it in Safari).
// The sandbox itself is `Models/ArtifactWeb.swift`.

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
                        // Aqua: the section head of the mock (20 pt bold, the count beside it), hairline rows.
                        Text("Artifacts").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                        Text("\(list.count)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
                            .contentTransition(.numericText())
                        Spacer()
                    }
                    .padding(.top, 52)
                    .padding(.bottom, 14)
                    Rectangle().fill(Theme.line).frame(height: 1)
                    ForEach(list) { a in
                        VStack(spacing: 0) {
                            ArtifactRow(artifact: a)
                            Rectangle().fill(Theme.line).frame(height: 1)
                        }
                        .motionTransition(Motion.item)
                    }
                }
                .motionTransition(Motion.item)
            }
        }
        .motion(Motion.standard, value: list.map(\.id))
        .task(id: orchestrator.workspaceId) { await store.loadArtifacts(orchestrator.workspaceId) }
    }
}

struct ArtifactRow: View {
    @Environment(AppStore.self) private var store
    var artifact: Artifact
    @State private var hover = false

    var body: some View {
        Button { store.openArtifact(artifact.id) } label: {
            HStack(alignment: .top, spacing: 12) {
                // Aqua: text-only rows, as in the Workspace column (`WorkspaceArtifactRow`); the title moves on hover.
                VStack(alignment: .leading, spacing: 3) {
                    Text(artifact.title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                        .offset(x: hover ? 6 : 0)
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
        .motion(Motion.quick, value: hover)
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
    /// The native yes a plan page's decision waits for (`ArtifactDecisionSheet`).
    let confirmer: ArtifactDecisionConfirmer
    var canGoBack = false
    var canGoForward = false
    var loading = false
    var pageTitle: String?
    var failure: String?
    /// The server accepted an approval of the whole plan from the page: the viewer closes (the reader sets it).
    @ObservationIgnored var onApproved: (@MainActor () -> Void)?
    var findText = ""
    var findMissed = false
    @ObservationIgnored private var observers: [NSKeyValueObservation] = []

    init(artifact: Artifact, api: APIClient) {
        self.artifact = artifact
        handler = ArtifactSchemeHandler(artifactId: artifact.id, fetch: AppStore.artifactFetch(api: api))
        let id = artifact.id
        // A plan page's Approve / Request changes (docs/API.md "Artifact bridge"). The closures hold the client and the id,
        // never the browser, so the web view → configuration → host chain has no cycle.
        let confirmer = ArtifactDecisionConfirmer()
        self.confirmer = confirmer
        let bridge = ArtifactBridgeHost(artifactId: id, version: artifact.version, platform: "mac", backend: .init(
            state: { try await api.send(ArtifactDecisionState.self, "GET", "artifacts/\(id)/decision") },
            decide: { try await api.send(ArtifactDecisionResult.self, "POST", "artifacts/\(id)/decision", body: $0) }),
            confirm: { await confirmer.ask($0) })
        webView = WKWebView(frame: .zero, configuration: ArtifactWeb.configuration(handler: handler, bridge: bridge))
        bridge.webView = webView
        super.init()
        bridge.onApproved = { [weak self] in self?.onApproved?() }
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
    /// Closes the reader (`store.viewingArtifact = nil`): it is a pane over the page, not a sheet, so `\.dismiss` is no use.
    var onClose: () -> Void
    @State private var browser: ArtifactBrowser
    @State private var showFind = false
    @State private var quick = ArtifactQuickActions()
    @FocusState private var findFocused: Bool

    init(artifact: Artifact, api: APIClient, onClose: @escaping () -> Void) {
        self.onClose = onClose
        _browser = State(initialValue: ArtifactBrowser(artifact: artifact, api: api))
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            if showFind { findBar.motionTransition(Motion.item) }
            Rectangle().fill(Theme.line).frame(height: 1)
            ZStack {
                ArtifactWebView(webView: browser.webView)
                if let f = browser.failure {
                    VStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle").font(.system(size: 22)).foregroundStyle(Theme.warning)
                        Text("Couldn't load this artifact").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                        Text(f).font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
                        Button("Try again") { browser.reload() }
                            .buttonStyle(OutlineCapsuleButtonStyle())
                    }
                    .padding(28)
                    .background(Theme.sheet, in: RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
                    .motionTransition(Motion.overlay)
                }
            }
        }
        // A pane over the page area (`RootView`): it takes whatever room the window leaves, no sheet-sized minimum.
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.surface)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Reader: \(browser.artifact.title)")
        // The sheet's inner state changes: the find bar, the load failure.
        .motion(Motion.standard, value: showFind)
        .motion(Motion.standard, value: browser.failure)
        .sheet(item: Binding(get: { browser.confirmer.asking }, set: { if $0 == nil { browser.confirmer.cancel() } })) { prompt in
            ArtifactDecisionSheet(prompt: prompt) { browser.confirmer.answer(prompt.id, $0) }.appAppearance()
        }
        .onDisappear { browser.confirmer.cancel() }
        // An approved plan has nothing left to read here: back to where it was opened (the page beneath this pane), with a
        // word, since the page's own "Approved" goes with the viewer. Same close and motion as Esc.
        .onAppear {
            browser.onApproved = { [store, onClose] in
                store.toast = "Plan approved"
                onClose()
            }
        }
    }

    private var toolbar: some View {
        let a = browser.artifact
        return HStack(spacing: 6) {
            // Back shares the title's baseline, so it reads as part of the title row, not the two-line block.
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                ViewerBackButton { onClose() }
                VStack(alignment: .leading, spacing: 1) {
                    Text(a.title).font(Theme.font(15, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Text([a.kindLabel, a.ownerName, a.version > 1 ? "v\(a.version)" : nil].compactMap { $0 }.joined(separator: " · "))
                        .font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
                .frame(minWidth: 170, alignment: .leading)
            }
            Spacer(minLength: 12)
            // What the AI suggests for this artifact (as many as fit; all of them in the ⋯ menu), then the menu with
            // the generic browser controls.
            ArtifactActionBar(artifact: a, quick: quick).layoutPriority(1)
            moreMenu.fixedSize()
        }
        .task(id: "\(a.id)@\(a.version)") { await quick.load(a, store: store) }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background { shortcuts }
    }

    /// Back, forward, reload, find, save and open in Safari.
    private var moreMenu: some View {
        Menu {
            if let actions = quick.actions, !actions.isEmpty {
                Section("Suggested") {
                    ForEach(Array(actions.enumerated()), id: \.offset) { i, action in
                        Button(action.label) { quick.run(i, browser.artifact, store: store) }.disabled(quick.sending != nil)
                    }
                }
            }
            Button { browser.webView.goBack() } label: { Label("Page Back", systemImage: "chevron.left") }
                .disabled(!browser.canGoBack)
            Button { browser.webView.goForward() } label: { Label("Page Forward", systemImage: "chevron.right") }
                .disabled(!browser.canGoForward)
            Button { reloadOrStop() } label: {
                Label(browser.loading ? "Stop" : "Reload", systemImage: browser.loading ? "xmark" : "arrow.clockwise")
            }
            Divider()
            Button { toggleFind() } label: { Label("Find in Page", systemImage: "magnifyingglass") }
            Button { save() } label: { Label("Save HTML…", systemImage: "square.and.arrow.down") }
            // A browser can't send a remote server's bearer token (it would get a 401), so only for This Mac.
            if !store.isRemote { Button { openInBrowser() } label: { Label("Open in Safari", systemImage: "safari") } }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.textStrong)
                .frame(width: 28, height: 24).contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More: every suggested action, page back, page forward, reload, find, save, open in Safari")
    }

    /// The menu's keyboard shortcuts (⌘[ ⌘] ⌘R ⌘F ⌘S), which a closed menu doesn't handle: zero-size buttons behind the bar.
    private var shortcuts: some View {
        ZStack {
            // ⌘[: back through the page's history, then (at its first page) out of the reader.
            Button("") { commandBracket() }.keyboardShortcut("[", modifiers: .command).disabled(store.showPalette)
            Button("") { browser.webView.goForward() }.keyboardShortcut("]", modifiers: .command).disabled(!browser.canGoForward)
            Button("") { reloadOrStop() }.keyboardShortcut("r", modifiers: .command)
            Button("") { toggleFind() }.keyboardShortcut("f", modifiers: .command)
            Button("") { save() }.keyboardShortcut("s", modifiers: .command)
            // Esc: the find bar first, then the reader (not while the ⌘K palette has the key).
            Button("") { escape() }.keyboardShortcut(.cancelAction).disabled(store.showPalette)
        }
        .buttonStyle(.plain)
        .frame(width: 0, height: 0)
        .opacity(0)
        .accessibilityHidden(true)
    }

    private func reloadOrStop() {
        if browser.loading { browser.webView.stopLoading() } else { browser.reload() }
    }

    private func commandBracket() {
        switch ViewerBackAction.forCommandBracket(canGoBack: browser.canGoBack) {
        case .pageBack: browser.webView.goBack()
        case .close: escape()
        }
    }

    private func escape() {
        if showFind { showFind = false; browser.findText = "" } else { onClose() }
    }

    private func toggleFind() {
        showFind.toggle()
        findFocused = showFind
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
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        // Aqua: the find bar is a hairline capsule inset in the sheet, not a filled strip.
        .background(Capsule().strokeBorder(Theme.line))
        .padding(.horizontal, 14).padding(.bottom, 10)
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

/// Confirms a plan page's Approve / Request changes. The page's script can post a decision by itself, so this sheet is what
/// makes it the user's: the server's plan title, the choice and everything that will be sent. Return confirms nothing (a
/// key typed into the page must not approve), Esc cancels. A note longer than its box has to be scrolled to its end before
/// the confirm button works (`ReadToEnd`).
struct ArtifactDecisionSheet: View {
    var prompt: ArtifactDecisionPrompt
    var answer: (Bool) -> Void
    @State private var readToEnd = false
    private var canConfirm: Bool { prompt.note.isEmpty || readToEnd }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Text(prompt.question).font(Theme.font(16, .semibold)).foregroundStyle(Theme.textStrong)
                Text(verbatim: prompt.title).font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if prompt.note.isEmpty {
                Text("No note goes with it.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Sent as your words (\(prompt.length) characters)").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.textFaint)
                    ReadToEnd(reached: $readToEnd) {
                        Text(verbatim: prompt.note).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                    }
                    .frame(height: 220)
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
                }
            }
            HStack(spacing: 8) {
                Spacer()
                Button("Cancel") { answer(false) }.buttonStyle(OutlineCapsuleButtonStyle()).keyboardShortcut(.cancelAction)
                Button(prompt.confirmLabel) { answer(true) }.buttonStyle(InkCapsuleButtonStyle())
                    .disabled(!canConfirm)
                    .help(canConfirm ? "" : "Read to the end of the note first")
                    .accessibilityHint(canConfirm ? "" : "Read to the end of the note first")
            }
        }
        .padding(22)
        .frame(width: 480)
        .background(Theme.sheet)
        .onDisappear { answer(false) }
    }
}

/// The viewer's quick actions for one artifact version: loaded once (`GET /artifact-actions/:id`), run by index. Shared by
/// the bar and the ⋯ menu.
@MainActor
@Observable
final class ArtifactQuickActions {
    /// nil while loading; empty when there are none.
    var actions: [ArtifactAction]?
    var sending: Int?
    var sent: Int?

    func load(_ a: Artifact, store: AppStore) async {
        actions = nil
        sent = nil
        actions = await store.artifactActions(a)
    }

    func run(_ i: Int, _ a: Artifact, store: AppStore) {
        guard sending == nil, let list = actions, list.indices.contains(i) else { return }
        let action = list[i]
        sending = i
        Task {
            if await store.runArtifactAction(a, index: i, label: action.label) { sent = i }
            sending = nil
        }
    }
}

/// The viewer's quick actions: the 2–4 buttons the publisher (or the server's model) suggested for this artifact, as
/// many as fit the toolbar (the ⋯ menu lists every one). A tap sends the action's prompt to the artifact's owner
/// (`POST /artifact-actions/:id`). A small spinner while they load, nothing at all when there are none.
struct ArtifactActionBar: View {
    @Environment(AppStore.self) private var store
    var artifact: Artifact
    var quick: ArtifactQuickActions

    var body: some View {
        if let actions = quick.actions {
            // The longest prefix that fits, so the title and Back never get squeezed out.
            ViewThatFits(in: .horizontal) {
                ForEach((0...actions.count).reversed(), id: \.self) { n in
                    HStack(spacing: 6) {
                        ForEach(Array(actions.prefix(n).enumerated()), id: \.offset) { i, a in button(a, index: i) }
                    }
                }
            }
        } else {
            Spinner(size: 10, color: Theme.textFaint).help("Suggesting actions…")
        }
    }

    private func button(_ a: ArtifactAction, index i: Int) -> some View {
        ArtifactActionButton(action: a, primary: i == 0, sending: quick.sending == i, sent: quick.sent == i) {
            quick.run(i, artifact, store: store)
        }
        .disabled(quick.sending != nil)
    }
}

/// One quick action, styled like the chat's decision buttons (`DecisionChoiceButton`): the first filled in the accent,
/// the rest outlined. Its prompt is the tooltip.
struct ArtifactActionButton: View {
    var action: ArtifactAction
    var primary: Bool
    var sending: Bool
    var sent: Bool
    var run: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: run) {
            HStack(spacing: 5) {
                if sending { Spinner(size: 9, color: primary ? Theme.onInk : Theme.textStrong) }
                else if sent { Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)) }
                Text(action.label).font(Theme.font(12.5, .medium)).lineLimit(1)
            }
            // Aqua: the first action is primary but not "needs you", so it is ink with paper text; the rest are
            // outlined capsules.
            .foregroundStyle(primary ? Theme.onInk : Theme.textStrong)
            .padding(.horizontal, 13).padding(.vertical, 6)
            .background(Capsule().fill(primary ? Theme.ink.opacity(hover ? 0.88 : 1) : (hover ? Theme.ink1 : Color.clear)))
            .overlay(Capsule().strokeBorder(primary ? Color.clear : (hover ? Theme.ink5 : Theme.line)))
            .contentShape(Capsule())
            .fixedSize()
            .motion(Motion.quick, value: hover)
            .motion(Motion.quick, value: sending)
            .motion(Motion.quick, value: sent)
        }
        .buttonStyle(CardPressStyle())
        .onHover { hover = $0 }
        .help(action.prompt)
    }
}

struct ArtifactWebView: NSViewRepresentable {
    let webView: WKWebView
    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
