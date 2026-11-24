import SwiftUI

/// The bottom bar's "+": bring back a project (a repo that had a Workspace on the Mac and isn't open now) or start a new
/// one on another repo on the Mac. Both go through the Mac's own routes (`GET /api/workspaces/known`,
/// `POST /api/workspaces`), which open a Workspace only on an existing git repo inside the Mac user's home: nothing is
/// cloned or created from the phone.
struct AddProjectSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let onOpened: (String) -> Void
    @State private var known: KnownWorkspaces?
    @State private var loadError: String?
    @State private var path = ""
    @State private var busy: String?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if let known {
                        if known.known.isEmpty {
                            Text("Nothing to bring back: every project Shephrd has had open is open.").foregroundStyle(.secondary)
                        }
                        ForEach(known.known) { k in
                            Button { open(k.root) } label: {
                                HStack(spacing: 12) {
                                    ProjectIcon(name: k.name, imageURL: nil, size: 34)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(k.name).foregroundStyle(.primary)
                                        Text(Self.tilde(k.root, home: known.home)).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                    Spacer()
                                    if busy == k.root { ProgressView() } else { Image(systemName: "arrow.uturn.backward.circle").foregroundStyle(Palette.accent) }
                                }
                            }
                            .tint(.primary)
                            .disabled(busy != nil)
                        }
                    } else if let loadError {
                        Label(loadError, systemImage: "wifi.exclamationmark").foregroundStyle(Palette.warning).font(.footnote)
                    } else {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                } header: {
                    Text("Bring back")
                } footer: {
                    Text("Projects that had a Workspace on your Mac and aren't open now.")
                }

                Section {
                    TextField("~/code/my-repo", text: $path)
                        .font(.body.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit { open(path) }
                    Button {
                        open(path)
                    } label: {
                        HStack {
                            Text("Open on my Mac")
                            Spacer()
                            if busy != nil && busy == path.trimmingCharacters(in: .whitespaces) { ProgressView() }
                        }
                    }
                    .disabled(path.trimmingCharacters(in: .whitespaces).isEmpty || busy != nil)
                } header: {
                    Text("New project")
                } footer: {
                    Text("The path of a git repo that already exists on your Mac, inside your home folder. Shephrd doesn't clone or create repos from your phone.")
                }

                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.warning) }
                }
            }
            .navigationTitle("Add a project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private func load() async {
        do {
            known = try await store.knownWorkspaces()
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func open(_ input: String) {
        let root = input.trimmingCharacters(in: .whitespaces)
        guard !root.isEmpty, busy == nil else { return }
        busy = root
        error = nil
        Task {
            do {
                onOpened(try await store.openWorkspace(root: root))
            } catch {
                self.error = error.localizedDescription
            }
            busy = nil
        }
    }

    static func tilde(_ path: String, home: String) -> String {
        path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }
}
