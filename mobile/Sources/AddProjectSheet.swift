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
    @FocusState private var pathFocused: Bool
    /// The sheet opens at content height; typing a path takes it to full height, so the keyboard doesn't cover the
    /// field and its "Open on my Mac" button (at 560pt the keyboard would cover most of the sheet).
    @State private var detent: PresentationDetent = .height(560)

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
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
                                            Text(k.name).font(.callout.weight(.medium)).foregroundStyle(Theme.text)
                                            Text(Self.tilde(k.root, home: known.home)).font(.caption.monospaced()).foregroundStyle(Theme.text3).lineLimit(1)
                                        }
                                        Spacer()
                                        if busy == k.root {
                                            ProgressView()
                                        } else {
                                            // An explicit "Reopen" capsule, so the row says what tapping it does.
                                            Label("Reopen", systemImage: "arrow.counterclockwise")
                                                .font(.subheadline.weight(.semibold))
                                                .padding(.horizontal, 12)
                                                .frame(minHeight: 30)
                                                .foregroundStyle(Theme.accent)
                                                .background(Theme.accentSoft, in: Capsule())
                                        }
                                    }
                                    .frame(minHeight: 44)
                                }
                                .tint(.primary)
                                .disabled(busy != nil)
                                .listRowBackground(Theme.surface1)
                            }
                        } else if let loadError {
                            Label(loadError, systemImage: "wifi.exclamationmark").foregroundStyle(Theme.needs).font(.footnote)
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
                            Image(systemName: "folder").font(.system(size: 17)).foregroundStyle(Theme.text3)
                            TextField("~/code/my-repo", text: $path)
                                .font(.callout.monospaced())
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.go)
                                .onSubmit { open(path) }
                                .focused($pathFocused)
                        }
                        .frame(minHeight: 50)
                        .id("path")
                        .listRowBackground(Theme.surface1)
                    } header: {
                        Text("New project")
                    } footer: {
                        VStack(alignment: .leading, spacing: 18) {
                            Text("The path of a git repo that already exists on your Mac, inside your home folder. Shephrd doesn't clone or create repos from your phone.")
                            // The primary action, full width under its field (it used to sit in the field's card and look disabled).
                            Button {
                                open(path)
                            } label: {
                                HStack(spacing: 8) {
                                    Text("Open on my Mac")
                                    if busy != nil && busy == path.trimmingCharacters(in: .whitespaces) { ProgressView().tint(Theme.onAccent) }
                                }
                            }
                            .buttonStyle(PrimaryButtonStyle())
                            .disabled(path.trimmingCharacters(in: .whitespaces).isEmpty || busy != nil)
                        }
                        .padding(.top, 4)
                    }

                    if let error {
                        Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Theme.needs).listRowBackground(Theme.surface1) }
                    }
                }
                .scrollContentBackground(.hidden)
                .background(Theme.sheet)
                // Drag the list down to put the keyboard away; while typing, the field stays in view (centred, so the
                // button in its footer shows under it).
                .scrollDismissesKeyboard(.interactively)
                .keepsVisible(pathFocused ? "path" : nil, in: proxy)
                .onChange(of: pathFocused) { _, f in if f { detent = .large } }
                .navigationTitle("Add a project")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() }.fontWeight(.semibold).tint(Theme.accent) } }
                .task { await load() }
                .refreshable { await load() }
            }
        }
        // Content height rather than a full-height sheet with half of it empty; drag up for the rest.
        .presentationDetents([.height(560), .large], selection: $detent)
        .presentationDragIndicator(.visible)
        .presentationBackground(Theme.sheet)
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
