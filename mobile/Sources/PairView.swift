import SwiftUI
import UIKit

/// Pair with the Mac: scan its QR code with the iPhone camera (opens this app with the link), paste the link, or type
/// the address and code by hand. The code is single use and expires after 5 minutes.
struct PairView: View {
    @Environment(MobileStore.self) private var store
    @State private var linkText = ""
    @State private var address = ""
    @State private var code = ""
    @State private var fingerprint = ""
    @State private var deviceName = UIDevice.current.name
    @State private var busy = false
    @State private var failure: String?
    @FocusState private var focus: Field?

    /// The form's text fields, in order: return moves to the next one, the last one pairs.
    enum Field: Hashable { case link, address, code, fingerprint, name }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                Form {
                    // The mark leads: the app icon, one title, one line on what pairing means.
                    Section {
                        VStack(spacing: 8) {
                            AppMarkTile(size: 84).padding(.bottom, 12)
                            Text(store.connection == nil ? "Pair with your Mac" : "Pair another server").font(.title.weight(.bold)).foregroundStyle(Theme.text)
                            Text(store.pendingLink == nil
                                 ? "On the Mac: Shephrd → Settings → Phone → turn it on → Pair a phone. Then scan the QR code with the Camera app, or paste the link below."
                                 : "Your phone follows this Mac's Workspaces and talks to their Workspace agents.")
                                .font(.callout).foregroundStyle(Theme.text2)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 20)
                        .listRowBackground(Color.clear)
                    }

                    if let link = store.pendingLink {
                        Section {
                            if let name = link.name {
                                LabeledContent("Server") { Text(name).font(.subheadline).foregroundStyle(Theme.text) }
                            }
                            LabeledContent("Mac") { Text(link.url.absoluteString).font(.subheadline.monospaced()).foregroundStyle(Theme.text2) }
                            LabeledContent("Code") { Text(link.code).font(.subheadline.monospaced()).tracking(0.6).foregroundStyle(Theme.text) }
                            LabeledContent("Certificate") {
                                if let fp = link.fingerprint {
                                    Label(String(fp.prefix(12)) + "…", systemImage: "lock.fill")
                                        .font(.subheadline.monospaced()).foregroundStyle(Theme.text2)
                                        .labelStyle(PinnedLabelStyle())
                                } else {
                                    Text("none (plain HTTP)").font(.subheadline).foregroundStyle(Theme.text3)
                                }
                            }
                        } header: {
                            Label("Pairing link read from the QR code", systemImage: "checkmark")
                                .font(.footnote.weight(.semibold)).foregroundStyle(Theme.done).textCase(nil)
                        }
                        .listRowBackground(Theme.surface1)
                    } else {
                        Section("Pairing link") {
                            TextField("shephrd-mobile://pair?…", text: $linkText, axis: .vertical)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .font(.footnote.monospaced())
                                // Multi-line, so return is a newline here: the keyboard's "Done" puts it away.
                                .focused($focus, equals: .link).id(Field.link)
                            Button("Paste from clipboard") { linkText = UIPasteboard.general.string ?? "" }
                        }
                        Section {
                            TextField("Mac address (https://192.168.1.5:4849)", text: $address)
                                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                                .focused($focus, equals: .address).id(Field.address)
                                .submitLabel(.next).onSubmit { focus = .code }
                            TextField("Code (ABCDE-FGHJK)", text: $code)
                                .textInputAutocapitalization(.characters).autocorrectionDisabled()
                                .focused($focus, equals: .code).id(Field.code)
                                .submitLabel(.next).onSubmit { focus = .fingerprint }
                            TextField("Certificate fingerprint (from the link)", text: $fingerprint)
                                .textInputAutocapitalization(.never).autocorrectionDisabled().font(.footnote.monospaced())
                                .focused($focus, equals: .fingerprint).id(Field.fingerprint)
                                .submitLabel(.next).onSubmit { focus = .name }
                        } header: {
                            Text("Or enter by hand")
                        }
                    }

                    Section {
                        TextField("Name shown on the Mac", text: $deviceName)
                            .focused($focus, equals: .name).id(Field.name)
                            .submitLabel(.go)
                            .onSubmit {
                                focus = nil
                                // Same as the Pair button, which is disabled while busy or without a usable link.
                                if !busy && resolvedLink != nil { Task { await pair() } }
                            }
                            .listRowBackground(Theme.surface1)
                    } header: {
                        Text("This phone")
                    } footer: {
                        VStack(alignment: .leading, spacing: 8) {
                            if let failure { Text(failure).foregroundStyle(Theme.destructive) }
                            // A Mac (full-access) link pasted here: say why Pair stays off.
                            if failure == nil, let refusal = pastedRefusal { Text(refusal).foregroundStyle(Theme.destructive) }
                            Text("The connection is pinned to your Mac's certificate. The phone reads your Workspaces and messages the Workspace agent; closing and spawning stay on the Mac, and merging a PR always asks you to confirm.")
                        }
                    }
                }
                .scrollContentBackground(.hidden)
                .background(Theme.bg)
                // Drag the form down to put the keyboard away; the focused field is kept above the keyboard and the Pair
                // button (which rides on the keyboard, in the bottom inset).
                .scrollDismissesKeyboard(.interactively)
                .keepsVisible(focus, in: proxy)
                .toolbar(.hidden, for: .navigationBar)
                .toolbar {
                    ToolbarItemGroup(placement: .keyboard) {
                        Spacer()
                        Button("Done") { focus = nil }.fontWeight(.semibold)
                    }
                }
                // One primary action, pinned to the bottom within thumb reach.
                .safeAreaInset(edge: .bottom) {
                    VStack(spacing: 4) {
                        Button {
                            Task { await pair() }
                        } label: {
                            HStack(spacing: 8) {
                                Text("Pair")
                                if busy { ProgressView().tint(Theme.onAccent) }
                            }
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(busy || resolvedLink == nil)
                        if store.pendingLink != nil {
                            Button("Use a different link") { store.pendingLink = nil }
                                .font(.callout.weight(.medium)).tint(Theme.accent)
                                .frame(minHeight: 44)
                        } else if store.addingServer {
                            // Pairing another server from the Servers menu: back to the active one.
                            Button("Cancel") { store.addingServer = false }
                                .font(.callout.weight(.medium)).tint(Theme.accent)
                                .frame(minHeight: 44)
                        }
                    }
                    .padding(.horizontal, Theme.Space.margin).padding(.top, 8).padding(.bottom, 4)
                    .background(Theme.bg)
                }
            }
        }
    }

    private var resolvedLink: PairLink? {
        if let link = store.pendingLink { return link }
        let trimmed = linkText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, let url = URL(string: trimmed), let link = PairLink(url) { return link }
        guard let url = URL(string: address.trimmingCharacters(in: .whitespaces)), url.host != nil, !code.isEmpty else { return nil }
        let fp = fingerprint.lowercased().filter(\.isHexDigit)
        if url.scheme == "https" && fp.count != 64 { return nil }
        return PairLink(url: url, code: code, fingerprint: fp.isEmpty ? nil : fp)
    }

    private var pastedRefusal: String? {
        let trimmed = linkText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed) else { return nil }
        return PairLink.refusal(url)
    }

    private func pair() async {
        guard let link = resolvedLink else { return }
        busy = true
        failure = nil
        do {
            try await store.pair(link, deviceName: deviceName)
        } catch {
            failure = error.localizedDescription
        }
        busy = false
    }
}

/// The pinned certificate's lock in the ok colour, then the fingerprint.
private struct PinnedLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.icon.font(.system(size: 12)).foregroundStyle(Theme.done)
            configuration.title
        }
    }
}
