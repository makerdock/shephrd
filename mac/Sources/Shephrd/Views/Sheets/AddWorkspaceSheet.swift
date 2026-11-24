import AppKit
import SwiftUI

/// Sidebar → "Reopen or add a Workspace…": reopen a repo that had a Workspace (`GET /workspaces/known`), or open one on
/// any existing git repo inside home (`POST /workspaces`). Nothing is cloned or created; the server checks the path
/// (server/src/workspaces/open.ts) and says why when it refuses. The phone's "+" tile uses the same two routes.
/// On a remote server the repos are on that box, so there is no file panel: type a path there (`~` is its home), or
/// reopen one from its known list.
struct AddWorkspaceSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var known: KnownWorkspaces?
    @State private var path = ""
    @State private var busy: String?
    @State private var error: String?
    /// The active server's client (the sheet works on whichever server the switcher has selected).
    private var api: APIClient { store.api }
    /// Off-screen renders pass the list in (`--render-add-workspace`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: KnownWorkspaces? = nil) {
        _known = State(initialValue: initial)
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
                            Button(busy == k.root ? "Opening…" : "Reopen") { open(k.root) }.disabled(busy != nil)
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
                    TextField("~/code/my-repo", text: $path).textFieldStyle(.roundedBorder).onSubmit { open(path) }
                    // A file panel only browses this Mac's disk.
                    if !store.isRemote { Button("Choose…") { choose() } }
                    Button(busy == path && !path.isEmpty ? "Opening…" : "Open") { open(path) }
                        .disabled(path.trimmingCharacters(in: .whitespaces).isEmpty || busy != nil)
                }
                Text(store.isRemote
                     ? "A path on \(store.serverName): an existing git repo inside its home folder (~ is the server's home). Shephrd doesn't clone or create repos."
                     : "An existing git repo inside your home folder. Shephrd doesn't clone or create repos.")
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack {
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
        }
        .padding(24)
        .frame(width: 520)
        .background(Theme.canvas)
        .task {
            guard !snapshot else { return }
            do { known = try await api.knownWorkspaces() } catch { self.error = Self.message(error) }
        }
    }

    private func open(_ root: String) {
        let root = root.trimmingCharacters(in: .whitespaces)
        guard !root.isEmpty, busy == nil else { return }
        busy = root
        error = nil
        Task {
            do {
                let result = try await api.openWorkspace(root: root)
                store.select(workspace: result.workspaceId)
                dismiss()
            } catch {
                self.error = Self.message(error)
            }
            busy = nil
        }
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = FileManager.default.homeDirectoryForCurrentUser
        panel.prompt = "Choose"
        if panel.runModal() == .OK, let url = panel.url { path = url.path }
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
