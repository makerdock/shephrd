import SwiftUI
import UIKit

/// Pair with the Mac: scan its QR code with the iPhone camera (opens this app with the link), paste the link, or type
/// the address and code by hand. The code is single use and expires after 5 minutes.
/// The server is the Mac or a box (`shephrd pair` there), so the copy says "server" unless it means the Mac app. At
/// accessibility text sizes the header goes compact (no mark, capped at `accessibility1`) and the pinned bar is capped
/// too, so at the largest text the pairing link field still starts on the first screen and the scroll indicator flashes
/// to say there is more. The fingerprint (only for an https address typed by hand) sits under Advanced.
/// Re-pairing (`MobileStore.repairingId`, from the connection error or ⋯ → Servers) names the server it replaces and
/// swaps the new pairing into that entry; a code for another server replaces nothing and offers to add it instead.
///
/// Aqua redesign: a large tight title, leading-aligned, over the steps; flat rows on the page; Pair is an ink capsule
/// (`InkCapsuleButtonStyle`); a failure is quiet red text. The two steps (enter a link / confirm a scanned one) swap
/// with `Motion.pageSwap`, and the hint over Pair and the failure line fade through `Motion`.
struct PairView: View {
    @Environment(MobileStore.self) private var store
    @State private var linkText = ""
    @State private var address = ""
    @State private var code = ""
    @State private var fingerprint = ""
    @State private var deviceName = UIDevice.current.name
    @State private var busy = false
    @State private var failure: String?
    /// The manual entry's fingerprint field, closed by default: it's in the link, and nobody types 64 hex digits.
    @State private var showAdvanced = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var focus: Field?

    /// The form's text fields, in order: return moves to the next one, the last one pairs.
    enum Field: Hashable { case link, address, code, fingerprint, name }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                Form {
                    // The mark leads: the app icon, one title, then numbered steps to get a pairing code.
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            if !typeSize.isAccessibilitySize {
                                AppMarkTile(size: 56).padding(.bottom, 10)
                            }
                            Text(title).font(Theme.font(40, .bold)).tracking(-0.8).foregroundStyle(Theme.text)
                                .lineSpacing(-4)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                            if let target = repairTarget {
                                Text("Replaces \(target.displayName)'s address, certificate and token with a new code from it. Its projects and this phone's settings stay.")
                                    .font(Theme.text(.callout)).foregroundStyle(Theme.text2)
                                    .multilineTextAlignment(.leading)
                            }
                            if store.pendingLink == nil {
                                PairSteps().padding(.top, 4)
                                    .motionTransition(Motion.pageSwap)
                            } else {
                                Text("Your phone follows this server's Workspaces and talks to their Workspace agents.")
                                    .font(Theme.text(.callout)).foregroundStyle(Theme.text2)
                                    .multilineTextAlignment(.leading)
                                    .motionTransition(Motion.pageSwap)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, typeSize.isAccessibilitySize ? 0 : 20)
                        // At the largest sizes an uncapped header filled the whole first screen and hid every field.
                        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                        .listRowBackground(Color.clear)
                    }

                    if let link = store.pendingLink {
                        Section {
                            if let name = link.name {
                                LabeledContent("Server") { Text(name).font(Theme.text(.subheadline)).foregroundStyle(Theme.text) }
                            }
                            LabeledContent("Address") { Text(link.url.absoluteString).font(.subheadline.monospaced()).foregroundStyle(Theme.text2) }
                            LabeledContent("Code") { Text(link.code).font(.subheadline.monospaced()).tracking(0.6).foregroundStyle(Theme.text) }
                            LabeledContent("Certificate") {
                                if let fp = link.fingerprint {
                                    Label(String(fp.prefix(12)) + "…", systemImage: "lock.fill")
                                        .font(.subheadline.monospaced()).foregroundStyle(Theme.text2)
                                        .labelStyle(PinnedLabelStyle())
                                } else {
                                    Text("none (plain HTTP)").font(Theme.text(.subheadline)).foregroundStyle(Theme.text3)
                                }
                            }
                        } header: {
                            Label("Pairing link read from the QR code", systemImage: "checkmark")
                                .font(Theme.text(.footnote, .semibold)).foregroundStyle(Theme.done).textCase(nil)
                        }
                        .listRowBackground(Color.clear)
                    } else {
                        Section("Pairing link") {
                            TextField("shephrd-mobile://pair?…", text: $linkText, axis: .vertical)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .font(Self.entryFont)
                                // Multi-line, so return is a newline here: the keyboard's "Done" puts it away.
                                .focused($focus, equals: .link).id(Field.link)
                            Button("Paste from clipboard") { linkText = UIPasteboard.general.string ?? "" }
                        }
                        .listRowBackground(Color.clear)
                        Section {
                            TextField("Server address (https://192.168.1.5:4849)", text: $address)
                                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                                .font(Self.entryFont)
                                .focused($focus, equals: .address).id(Field.address)
                                .submitLabel(.next).onSubmit { focus = .code }
                            TextField("Code (ABCDE-FGHJK)", text: $code)
                                .textInputAutocapitalization(.characters).autocorrectionDisabled()
                                .font(Self.entryFont)
                                .focused($focus, equals: .code).id(Field.code)
                                .submitLabel(.next)
                                .onSubmit {
                                    // An https address still needs the fingerprint: return goes there, open or not.
                                    if manualEntry == .needsFingerprint { showFingerprint() } else { focus = showAdvanced ? .fingerprint : .name }
                                }
                            DisclosureGroup("Advanced", isExpanded: $showAdvanced) {
                                TextField("Certificate fingerprint", text: $fingerprint)
                                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                                    .font(Self.entryFont)
                                    .focused($focus, equals: .fingerprint).id(Field.fingerprint)
                                    .submitLabel(.next).onSubmit { focus = .name }
                                Text("Needed for an https address: the 64 characters after fp= in the pairing link.")
                                    .font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                            }
                            .tint(Theme.text2)
                        } header: {
                            Text("Or enter by hand")
                        }
                        .listRowBackground(Color.clear)
                    }

                    Section {
                        TextField("Name shown in Paired devices", text: $deviceName)
                            .focused($focus, equals: .name).id(Field.name)
                            .submitLabel(.go)
                            .onSubmit {
                                focus = nil
                                // Same as the Pair button, which is disabled while busy or without a usable link.
                                if !busy && resolvedLink != nil { Task { await pair() } }
                            }
                            .listRowBackground(Color.clear)
                    } header: {
                        Text("This phone")
                    } footer: {
                        VStack(alignment: .leading, spacing: 8) {
                            if let failure { Text(failure).foregroundStyle(Theme.destructive).motionTransition(Motion.item) }
                            // The re-pair's code was for another server: keep it as one of its own, or try another code.
                            if let other = store.otherServer {
                                Button("Add \(other.displayName) as another server") { store.adoptOtherServer() }
                                    .buttonStyle(NeedsButtonStyle(answers: true, height: 34))
                            }
                            // A Mac (full-access) link pasted here: say why Pair stays off.
                            if failure == nil, let refusal = pastedRefusal { Text(refusal).foregroundStyle(Theme.destructive) }
                            Text("The connection is pinned to the server's certificate. The phone reads your Workspaces and messages the Workspace agent; closing and spawning stay in the Mac app, and merging a PR always asks you to confirm.")
                        }
                    }
                }
                .scrollContentBackground(.hidden)
                .background(Theme.bg)
                .tint(Theme.accent)
                // The step change (a scanned link arriving, "Use a different link") and the failure line.
                .motion(Motion.page, value: store.pendingLink == nil)
                .motion(value: failure)
                // Drag the form down to put the keyboard away; the focused field is kept above the keyboard and the Pair
                // button (which rides on the keyboard, in the bottom inset).
                .scrollDismissesKeyboard(.interactively)
                // The form runs past the first screen at large text: show that it scrolls.
                .scrollIndicatorsFlash(onAppear: true)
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
                        // What Pair still needs, so a disabled button reads as "not yet", not as broken.
                        if let pairHint {
                            if needsFingerprint {
                                // The field it names may be folded away under Advanced: the hint goes there.
                                Button { showFingerprint() } label: {
                                    Text(pairHint).font(Theme.text(.footnote)).multilineTextAlignment(.center)
                                        .frame(maxWidth: .infinity, minHeight: 44)
                                }
                                .tint(Theme.accent)
                            } else {
                                Text(pairHint).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                                    .multilineTextAlignment(.center)
                                    .frame(maxWidth: .infinity)
                                    .padding(.bottom, 4)
                            }
                        }
                        Button {
                            Task { await pair() }
                        } label: {
                            HStack(spacing: 8) {
                                Text("Pair")
                                if busy { ProgressView().tint(Theme.text3).transition(.opacity) }
                            }
                        }
                        .buttonStyle(InkCapsuleButtonStyle())
                        .disabled(busy || resolvedLink == nil)
                        if store.pendingLink != nil {
                            Button("Use a different link") { withAnimation(Motion.page) { store.pendingLink = nil } }
                                .font(Theme.text(.callout, .medium)).tint(Theme.text2)
                                .frame(minHeight: 44)
                        } else if store.addingServer {
                            // Pairing another server (or re-pairing one) from the Servers menu: back to the active one.
                            Button("Cancel") { store.cancelRepair() }
                                .font(Theme.text(.callout, .medium)).tint(Theme.text2)
                                .frame(minHeight: 44)
                        }
                    }
                    .motion(value: pairHint)
                    .motion(Motion.quick, value: busy)
                    .padding(.horizontal, Theme.Space.margin).padding(.top, 8).padding(.bottom, 4)
                    // The pinned bar stays a bar at the largest text, so the form above keeps room to scroll.
                    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                    .background(Theme.bg)
                }
            }
        }
    }

    /// The server being re-paired, if this is a re-pair.
    private var repairTarget: Connection? {
        store.repairingId.flatMap { id in store.servers.connections.first { $0.id == id } }
    }

    private var title: String {
        if let target = repairTarget { return "Re-pair \(target.displayName)" }
        return store.connection == nil ? "Pair with Shephrd" : "Pair another server"
    }

    private var resolvedLink: PairLink? {
        if let link = store.pendingLink { return link }
        let trimmed = linkText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, let url = URL(string: trimmed), let link = PairLink(url) { return link }
        guard case let .ready(url, code, fp) = manualEntry else { return nil }
        return PairLink(url: url, code: code, fingerprint: fp)
    }

    private var manualEntry: ManualPairEntry { ManualPairEntry.read(address: address, code: code, fingerprint: fingerprint) }

    /// Address, code, fingerprint and link: the strings a person copies from the server, in one font.
    private static let entryFont = Font.callout.monospaced()

    /// One line over Pair on what it still needs; nil when it's ready, busy, or confirming a scanned link.
    private var pairHint: String? {
        guard store.pendingLink == nil, !busy, resolvedLink == nil else { return nil }
        if !linkText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            // The footer already says why a Mac (full-access) link is refused.
            return pastedRefusal == nil ? "That isn't a whole pairing link (shephrd-mobile://pair?…). Copy it again." : nil
        }
        if ManualPairEntry.isEmpty(address: address, code: code, fingerprint: fingerprint) {
            return "Paste the pairing link, or enter the address and code."
        }
        return manualEntry.hint
    }

    /// The manual entry's fingerprint is the one thing missing (a link in progress has its own hint).
    private var needsFingerprint: Bool {
        manualEntry == .needsFingerprint && linkText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Opens Advanced and moves to the fingerprint field.
    private func showFingerprint() {
        guard !showAdvanced else { focus = .fingerprint; return }
        withAnimation(Motion.standard) { showAdvanced = true }
        // The field only exists once the group has opened.
        Task {
            try? await Task.sleep(for: .milliseconds(350))
            focus = .fingerprint
        }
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
            if store.repairingId != nil {
                try await store.repair(link, deviceName: deviceName)
            } else {
                try await store.pair(link, deviceName: deviceName)
            }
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
            configuration.icon.font(Theme.font(12)).foregroundStyle(Theme.done)
            configuration.title
        }
    }
}

/// How to get a pairing code, as short numbered steps (it used to be one centered arrow chain).
private struct PairSteps: View {
    private let steps = [
        "On your Mac, open Shephrd Settings and choose Phone.",
        "Turn on phone access, then click Pair a phone.",
        "Scan the QR code with the Camera app, or paste the link below.",
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("\(index + 1).").monospacedDigit().foregroundStyle(Theme.text3)
                    Text(step).foregroundStyle(Theme.text2)
                }
            }
            Text("Pairing with a server instead? Run `shephrd pair` on it.")
                .font(Theme.text(.footnote)).foregroundStyle(Theme.text3)
                .padding(.top, 2)
        }
        .font(Theme.text(.callout))
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
