import AppKit
import SwiftUI

/// Sidebar → "Reopen or add a Workspace…": reopen a repo that had a Workspace (`GET /workspaces/known`), or open one on
/// an existing git repo or an HTTPS/SSH URL (`POST /workspaces`). The server checks the path
/// (server/src/workspaces/open.ts) and says why when it refuses. The phone's "+" tile uses the same two routes.
/// On a remote server the repos are on that box, so there is no file panel: type a path there (`~` is its home), or
/// reopen one from its known list.
/// The GitHub tab (`AddWorkspaceGitHub`) picks a repo from the server's `gh` login, clones it and opens it (`/github/*`).
struct AddWorkspaceSheet: View {
    enum Source: String, CaseIterable, Identifiable {
        case local, github
        var id: String { rawValue }
    }

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var known: KnownWorkspaces?
    @State private var flow: WorkspaceOpenFlow
    @State private var source: Source
    /// The GitHub tab's clone: here, so it isn't lost when you switch tabs.
    @State private var clone: GithubCloneFlow
    /// Off-screen renders of the GitHub tab pass its state in (`--render-add-workspace-github`).
    private let github: AddWorkspaceGitHub?
    /// The active server's client (the sheet works on whichever server the switcher has selected).
    private var api: APIClient { store.api }
    /// Off-screen renders pass the list in (`--render-add-workspace`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: KnownWorkspaces? = nil, flow: WorkspaceOpenFlow? = nil, source: Source = .local, github: AddWorkspaceGitHub? = nil,
         clone: GithubCloneFlow? = nil) {
        _known = State(initialValue: initial)
        _flow = State(initialValue: flow ?? WorkspaceOpenFlow())
        _source = State(initialValue: source)
        _clone = State(initialValue: clone ?? GithubCloneFlow())
        self.github = github
        snapshot = initial != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            SheetHeading(title: "Reopen or add a Workspace", subtitle: store.isRemote ? "On \(store.serverName)" : nil)

            SettingsSegmented("Source", selection: $source, options: [(Source.local, "Folder or URL"), (.github, "GitHub")])
                .disabled(flow.busy != nil)

            // The sheet's two sources swap as pages.
            Group {
                if source == .github {
                    github ?? AddWorkspaceGitHub(home: known?.home, flow: flow, clone: clone)
                } else {
                    VStack(alignment: .leading, spacing: 18) {
                        localSource
                        GithubCloneLine(clone: clone)
                    }
                }
            }
            .id(source)
            .motionTransition(Motion.pageSwap)

            if let phase = flow.phase {
                HStack(spacing: 8) {
                    Spinner(size: 14)
                    Text(phase).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong).contentTransition(.opacity)
                    Text("The Workspace agent starts automatically.").font(Theme.font(11.5)).foregroundStyle(Theme.text)
                }
                .motionTransition(Motion.item)
            }

            if let error = flow.error {
                SettingsNotice(text: error)
                if let source = flow.duplicateSource {
                    // One Workspace per repo: the server refused; this is the explicit override.
                    Button("Open anyway") { open(source, allowDuplicateRepo: true) }.disabled(flow.busy != nil)
                }
            }

            HStack {
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(.settingsPrimary).keyboardShortcut(.cancelAction).disabled(flow.busy != nil)
            }
        }
        .padding(24)
        .frame(width: source == .github ? 580 : 520)
        // Each step of the sheet: the source, the known list loading, a URL revealing "Clone into", opening, an error.
        .motion(Motion.page, value: source)
        .motion(value: known == nil)
        .motion(value: WorkspaceOpenFlow.isRepoURL(flow.input))
        .motion(value: flow.phase)
        .motion(value: flow.error)
        .motion(Motion.quick, value: flow.busy)
        .motion(value: clone.job?.id)
        .settingsSheet()
        .interactiveDismissDisabled(flow.busy != nil)
        // One tab's error is not the other's.
        .onChange(of: source) { flow.error = nil }
        .task(id: clone.job?.id) {
            guard !snapshot, let id = await clone.follow(read: { try await api.githubCloneJob(id: $0) }) else { return }
            await store.loadState()
            // Opening something on the other tab: leave the selection to that.
            guard flow.busy == nil else { return }
            store.select(workspace: id)
            store.tabByWorkspace[id] = .workspaceAgent
            dismiss()
        }
        .task {
            guard !snapshot else { return }
            do {
                known = try await api.knownWorkspaces()
                if let known { flow.setDefaultParent(home: known.home, remote: store.isRemote) }
            } catch { flow.error = Self.message(error) }
        }
    }

    /// Reopen a known repo, or add one by folder path or git URL.
    @ViewBuilder
    private var localSource: some View {
        @Bindable var flow = flow
        VStack(alignment: .leading, spacing: 8) {
            SettingsSection(title: "Reopen", detail: known.map { "\($0.known.count)" }) {
            if let known {
                if known.known.isEmpty {
                    SettingsRow(dot: .off, title: "Nothing to reopen", subtitle: "Every repo that had a Workspace is open.", tone: Theme.text)
                }
                ForEach(known.known.prefix(12)) { k in
                    SettingsRowFrame(minHeight: 48) {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(k.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
                            Text(Self.tilde(k.root, home: known.home)).font(Theme.mono(11)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                        }
                        Spacer()
                        Button(flow.busy == k.root ? "Opening…" : "Reopen") { open(k.root) }.disabled(flow.busy != nil)
                    }
                    }
                    .motionTransition(Motion.item)
                }
            } else {
                SettingsSkeleton(rows: 2)
            }
            }
        }

        VStack(alignment: .leading, spacing: 8) {
            SettingsSection(title: "Add a repo") {
            VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                TextField("Folder path or git URL", text: $flow.input).textFieldStyle(.settingsField).onSubmit { open(flow.input) }
                    .disabled(flow.busy != nil)
                // A file panel only browses this Mac's disk.
                if !store.isRemote && !WorkspaceOpenFlow.isRepoURL(flow.input) {
                    Button("Choose…") { choose(parent: false) }.disabled(flow.busy != nil)
                }
                Button(WorkspaceOpenFlow.isRepoURL(flow.input) ? "Clone & Open" : "Open") { open(flow.input) }
                    .buttonStyle(.settingsPrimary)
                    .disabled(flow.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || flow.busy != nil ||
                              (WorkspaceOpenFlow.isRepoURL(flow.input) && flow.parentDir.isEmpty))
            }
            if WorkspaceOpenFlow.isRepoURL(flow.input) {
                VStack(alignment: .leading, spacing: 8) {
                Text("Clone into").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                HStack(spacing: 6) {
                    TextField("Absolute parent folder", text: $flow.parentDir).textFieldStyle(.settingsField)
                        .disabled(flow.busy != nil)
                    if !store.isRemote { Button("Choose…") { choose(parent: true) }.disabled(flow.busy != nil) }
                }
                }
                .motionTransition(Motion.item)
            }
            Text(store.isRemote
                 ? "Open a repo on \(store.serverName), or clone an HTTPS or SSH URL into a new folder inside its home."
                 : "Open a local repo, or clone an HTTPS or SSH URL into a new folder inside your home.")
                .font(Theme.font(12)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 12)
            }
        }
    }

    private func open(_ root: String, allowDuplicateRepo: Bool = false) {
        Task {
            if await flow.open(root, store: store, allowDuplicateRepo: allowDuplicateRepo) != nil { dismiss() }
        }
    }

    private func choose(parent: Bool) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = flow.parentDir.isEmpty ? FileManager.default.homeDirectoryForCurrentUser : URL(fileURLWithPath: flow.parentDir)
        panel.prompt = "Choose"
        if panel.runModal() == .OK, let url = panel.url {
            flow.parentDir = url.path
            if !parent { flow.input = url.path }
        }
    }

    static func tilde(_ path: String, home: String) -> String {
        path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }

    /// Whether the server refused because another Workspace already has this repo (409 `duplicate_repo`).
    static func isDuplicateRepo(_ error: Error) -> Bool {
        guard case APIClient.APIError.http(409, let body) = error, let data = body.data(using: .utf8) else { return false }
        return (try? JSONDecoder().decode(DuplicateRepoError.self, from: data))?.code == "duplicate_repo"
    }

    /// The server's `{error}` when there is one ("No folder at …"), not "HTTP 404: {…}".
    static func message(_ error: Error) -> String {
        if case APIClient.APIError.http(_, let body) = error,
           let data = body.data(using: .utf8),
           let json = try? JSONDecoder().decode([String: String?].self, from: data),
           let message = json["error"] ?? nil {
            return message
        }
        return error.localizedDescription
    }
}

/// `--render-add-workspace <dir>`: the sheet off screen with the live `GET /api/workspaces/known`, then exits.
@MainActor
enum AddWorkspaceSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        guard let data = try? Data(contentsOf: APIClient.defaultBaseURL.appendingPathComponent("workspaces/known")),
              let known = try? JSONDecoder().decode(KnownWorkspaces.self, from: data) else {
            print("couldn't read GET /api/workspaces/known")
            exit(1)
        }
        let r = ImageRenderer(content: AddWorkspaceSheet(initial: known).environment(AppStore(demo: true)).environment(\.colorScheme, SnapshotLook.scheme))
        r.scale = 2
        let file = url.appendingPathComponent("add-workspace.png")
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
        exit(0)
    }
}
