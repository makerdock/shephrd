import SwiftUI

/// The bottom bar's "+": bring back a project (a repo that had a Workspace on the Mac and isn't open now) or start a new
/// one on another repo on the Mac. Both go through the Mac's own routes (`GET /api/workspaces/known`,
/// `POST /api/workspaces`), which open a Workspace only on an existing git repo inside the Mac user's home — or clone an
/// HTTPS or SSH git URL into a folder inside it (the same route, `repoUrl` + `parentDir`; the server checks both).
/// The **GitHub** tab (AddProjectGitHub.swift) is the Mac's: pick you or an org, search, Add (clone + open) or Open.
struct AddProjectSheet: View {
    enum Mode: String, CaseIterable { case folder = "Folder or URL", github = "GitHub" }

    @MainActor init(fixture: AddProjectFixture? = nil, onOpened: @escaping (String) -> Void) {
        self.onOpened = onOpened
        self.fixture = fixture
        _mode = State(initialValue: fixture?.mode ?? .folder)
        _known = State(initialValue: fixture?.known)
        let b = GitHubBrowser()
        fixture?.seed?(b)
        _browser = State(initialValue: b)
    }

    private let fixture: AddProjectFixture?
    @State private var mode: Mode
    @State private var browser: GitHubBrowser
    private var feed: GitHubFeed { fixture?.feed ?? store.githubFeed }
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let onOpened: (String) -> Void
    @State private var known: KnownWorkspaces?
    @State private var loadError: String?
    @State private var path = ""
    /// Where a repo URL is cloned, an absolute folder on the Mac (default: its home; the field shows whenever the
    /// input is a URL). The phone can't stat the Mac's disk, so the server's refusal is what a bad folder gets.
    @State private var parent = ""
    @State private var busy: String?
    @State private var error: String?
    @FocusState private var pathFocused: Bool
    /// The sheet opens at content height; typing a path takes it to full height, so the keyboard doesn't cover the
    /// field and its "Open on my Mac" button (at 560pt the keyboard would cover most of the sheet).
    @State private var detent: PresentationDetent = .height(560)

    /// The input as a git URL (the Mac's `WorkspaceOpenFlow.isRepoURL`, same rule): `scheme://…` or the SSH
    /// `git@host:owner/repo` shape — anything else is read as a folder path.
    private var isRepoURL: Bool {
        let value = path.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.contains("://") || (!value.hasPrefix("/") && !value.hasPrefix("~") && value.contains(":"))
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    Section {
                        Picker("Add from", selection: $mode) {
                            ForEach(Mode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                        }
                        .pickerStyle(.segmented)
                        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                        .listRowBackground(Color.clear)
                    }

                    if mode == .github {
                        GitHubSections(browser: browser, feed: feed, home: known?.home, reopening: busy,
                                       onAdd: { r in Task { await browser.start(feed, r) } },
                                       onOpen: { reopen($0) })
                        if let error {
                            Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(HomeTone.warning).listRowBackground(Theme.surface1) }
                        }
                    } else {
                    Section {
                        if let known {
                            if known.known.isEmpty {
                                Text("Nothing to bring back: every project Shephrd has had open is open.").foregroundStyle(Theme.text2)
                            }
                            ForEach(known.known) { k in
                                Button { open(k.root) } label: {
                                    HStack(spacing: 12) {
                                        ProjectIcon(name: k.name, imageURL: nil, size: 36)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(k.name).font(Theme.text(.callout, .medium)).foregroundStyle(Theme.text)
                                            Text(Self.tilde(k.root, home: known.home)).font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(1)
                                        }
                                        Spacer()
                                        if busy == k.root {
                                            ProgressView()
                                        } else {
                                            // An explicit "Reopen" capsule, so the row says what tapping it does.
                                            Label("Reopen", systemImage: "arrow.counterclockwise")
                                                .font(Theme.text(.subheadline, .semibold))
                                                .padding(.horizontal, 12)
                                                .frame(minHeight: 30)
                                                .foregroundStyle(Theme.accent)
                                                // Aqua: a secondary action is an outlined capsule.
                                                .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                                        }
                                    }
                                    .frame(minHeight: 44)
                                }
                                .tint(.primary)
                                .disabled(busy != nil)
                                .listRowBackground(Theme.surface1)
                            }
                        } else if let loadError {
                            Label(loadError, systemImage: "wifi.exclamationmark").foregroundStyle(HomeTone.warning).font(Theme.text(.footnote))
                        } else {
                            ProgressView().frame(maxWidth: .infinity)
                        }
                    } header: {
                        Text("Bring back")
                    } footer: {
                        Text("Projects that had a Workspace on your Mac and aren't open now.")
                    }

                    Section {
                        HStack(spacing: 10) {
                            Image(systemName: isRepoURL ? "link" : "folder").font(Theme.font(17)).foregroundStyle(Theme.text3)
                            TextField("~/code/my-repo or a git URL", text: $path)
                                .font(.callout.monospaced())
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .keyboardType(.asciiCapable)
                                .submitLabel(.go)
                                .onSubmit { open(path) }
                                .focused($pathFocused)
                        }
                        .frame(minHeight: 50)
                        .id("path")
                        .listRowBackground(Theme.surface1)
                        if isRepoURL {
                            HStack(spacing: 10) {
                                Image(systemName: "arrow.down.doc").font(Theme.font(17)).foregroundStyle(Theme.text3)
                                TextField("Clone into (folder on your Mac)", text: $parent)
                                    .font(.callout.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .submitLabel(.go)
                                    .onSubmit { open(path) }
                                    .focused($pathFocused)
                            }
                            .frame(minHeight: 50)
                            .listRowBackground(Theme.surface1)
                        }
                    } header: {
                        Text(isRepoURL ? "Clone a repository" : "New project")
                    } footer: {
                        VStack(alignment: .leading, spacing: 18) {
                            if isRepoURL {
                                Text("Your Mac clones the repo — from GitHub or any git host — into the folder above and opens it as a project. To pick from your GitHub repos, use the Mac's GitHub tab.")
                            } else {
                                Text("The path of a git repo that already exists on your Mac, inside your home folder — or a GitHub (or any git) URL to clone, like https://github.com/owner/repo.")
                            }
                            // The primary action, full width under its field (it used to sit in the field's card and look disabled).
                            Button {
                                open(path)
                            } label: {
                                HStack(spacing: 8) {
                                    Text(isRepoURL ? "Clone & open on my Mac" : "Open on my Mac")
                                    if busy != nil && busy == path.trimmingCharacters(in: .whitespaces) { ProgressView().tint(Theme.onAccent) }
                                }
                            }
                            .buttonStyle(PrimaryButtonStyle())
                            .disabled(path.trimmingCharacters(in: .whitespaces).isEmpty || busy != nil ||
                                      (isRepoURL && parent.trimmingCharacters(in: .whitespaces).isEmpty))
                        }
                        .padding(.top, 4)
                    }

                    if let error {
                        Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(HomeTone.warning).listRowBackground(Theme.surface1) }
                    }
                    }
                }
                .scrollContentBackground(.hidden)
                .background(Theme.sheet)
                // The sheet's inner steps move through `Motion`: Bring back ↔ GitHub, the list arriving, the clone
                // field appearing for a URL, a row going busy, an error line.
                .motion(value: mode)
                .motion(value: known == nil)
                .motion(value: isRepoURL)
                .motion(Motion.quick, value: busy)
                .motion(value: error)
                .motion(value: loadError)
                // And the GitHub tab's: signed in → the repos, an account switched, a search narrowing, a clone
                // starting, moving on and finishing.
                .motion(value: browser.owners == nil)
                .motion(value: browser.owner)
                .motion(value: browser.repos.map(\.id))
                .motion(value: browser.job?.state)
                .motion(value: browser.error)
                // Drag the list down to put the keyboard away; while typing, the field stays in view (centred, so the
                // button in its footer shows under it).
                .scrollDismissesKeyboard(.interactively)
                .keepsVisible(pathFocused ? "path" : nil, in: proxy)
                .onChange(of: pathFocused) { _, f in if f { detent = .large } }
                // A list of repos wants the height (and the keyboard for its search); drag down for the short sheet.
                .onChange(of: mode) { _, m in if m == .github { detent = .large } }
                .onAppear { if mode == .github { detent = .large } }
                .navigationTitle("Add a project")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() }.fontWeight(.semibold).tint(Theme.accent) } }
                .task { await load() }
                .refreshable {
                    await load()
                    if mode == .github { await browser.loadOwners(feed) }
                }
                // A clone the GitHub tab started: follow it until it settles, then open the project it made.
                .task(id: browser.job?.id) {
                    guard browser.running, let id = await browser.follow(feed) else { return }
                    await store.reloadAfterOpen()
                    onOpened(id)
                }
            }
        }
        // Content height rather than a full-height sheet with half of it empty; drag up for the rest.
        .presentationDetents([.height(560), .large], selection: $detent)
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.sheet)
    }

    private func load() async {
        guard fixture == nil else { return }
        do {
            known = try await store.knownWorkspaces()
            loadError = nil
            if parent.isEmpty, let home = known?.home { parent = home }
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func open(_ input: String) {
        let source = input.trimmingCharacters(in: .whitespaces)
        guard !source.isEmpty, busy == nil else { return }
        let parentDir = parent.trimmingCharacters(in: .whitespaces)
        guard !isRepoURL || !parentDir.isEmpty else {
            error = "Choose a folder on your Mac to clone into."
            return
        }
        busy = source
        error = nil
        Task {
            do {
                if isRepoURL {
                    onOpened(try await store.cloneWorkspace(repoUrl: source, parentDir: parentDir))
                } else {
                    onOpened(try await store.openWorkspace(root: source))
                }
            } catch {
                self.error = error.localizedDescription
            }
            busy = nil
        }
    }

    /// A repo that was already a project: go to the open one, or reopen the one that had a Workspace.
    private func reopen(_ ws: GithubRepoWorkspace) {
        if ws.state == .open, let id = ws.workspaceId {
            onOpened(id)
            return
        }
        guard busy == nil else { return }
        busy = ws.root
        error = nil
        Task {
            do { onOpened(try await store.openWorkspace(root: ws.root)) } catch { self.error = error.localizedDescription }
            busy = nil
        }
    }

    static func tilde(_ path: String, home: String) -> String {
        path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }
}
