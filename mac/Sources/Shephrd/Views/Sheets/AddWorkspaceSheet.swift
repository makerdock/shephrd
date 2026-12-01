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
            VStack(alignment: .leading, spacing: 4) {
                Text("Reopen or add a Workspace").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
                if store.isRemote {
                    Text("On \(store.serverName)").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
            }

            Picker("Source", selection: $source) {
                Text("Folder or URL").tag(Source.local)
                Text("GitHub").tag(Source.github)
            }
            .pickerStyle(.segmented).labelsHidden().fixedSize().disabled(flow.busy != nil)

            if source == .github {
                github ?? AddWorkspaceGitHub(home: known?.home, flow: flow, clone: clone)
            } else {
                localSource
                GithubCloneLine(clone: clone)
            }

            if let phase = flow.phase {
                HStack(spacing: 8) {
                    Spinner(size: 14)
                    Text(phase).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                    Text("The Workspace agent starts automatically.").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                }
            }

            if let error = flow.error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack {
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).disabled(flow.busy != nil)
            }
        }
        .padding(24)
        .frame(width: source == .github ? 580 : 520)
        .background(Theme.canvas)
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
            Text("Reopen").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            if let known {
                if known.known.isEmpty {
                    Text("Nothing to reopen: every repo that had a Workspace is open.").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
                ForEach(known.known.prefix(12)) { k in
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(k.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                            Text(Self.tilde(k.root, home: known.home)).font(Theme.mono(11)).foregroundStyle(Theme.textFaint).lineLimit(1)
                        }
                        Spacer()
                        Button(flow.busy == k.root ? "Opening…" : "Reopen") { open(k.root) }.disabled(flow.busy != nil)
                    }
                    .padding(.vertical, 4)
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }

        Rectangle().fill(Theme.line).frame(height: 1)

        VStack(alignment: .leading, spacing: 8) {
            Text("Add a repo").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            HStack {
                TextField("Folder path or git URL", text: $flow.input).textFieldStyle(.roundedBorder).onSubmit { open(flow.input) }
                    .disabled(flow.busy != nil)
                // A file panel only browses this Mac's disk.
                if !store.isRemote && !WorkspaceOpenFlow.isRepoURL(flow.input) {
                    Button("Choose…") { choose(parent: false) }.disabled(flow.busy != nil)
                }
                Button(WorkspaceOpenFlow.isRepoURL(flow.input) ? "Clone & Open" : "Open") { open(flow.input) }
                    .disabled(flow.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || flow.busy != nil ||
                              (WorkspaceOpenFlow.isRepoURL(flow.input) && flow.parentDir.isEmpty))
            }
            if WorkspaceOpenFlow.isRepoURL(flow.input) {
                Text("Clone into").font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                HStack {
                    TextField("Absolute parent folder", text: $flow.parentDir).textFieldStyle(.roundedBorder)
                        .disabled(flow.busy != nil)
                    if !store.isRemote { Button("Choose…") { choose(parent: true) }.disabled(flow.busy != nil) }
                }
            }
            Text(store.isRemote
                 ? "Open a repo on \(store.serverName), or clone an HTTPS or SSH URL into a new folder inside its home."
                 : "Open a local repo, or clone an HTTPS or SSH URL into a new folder inside your home.")
                .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func open(_ root: String) {
        Task {
            if await flow.open(root, store: store) != nil { dismiss() }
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
        let r = ImageRenderer(content: AddWorkspaceSheet(initial: known).environment(AppStore(demo: true)).environment(\.colorScheme, .dark))
        r.scale = 2
        let file = url.appendingPathComponent("add-workspace.png")
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
        exit(0)
    }
}
