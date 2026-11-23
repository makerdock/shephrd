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

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Image(systemName: "iphone.and.arrow.forward").font(.largeTitle).foregroundStyle(Palette.accent)
                        Text("Connect to your Mac").font(.title2.bold())
                        Text("On the Mac: Shephrd → Settings → Phone → turn it on → Pair a phone. Then scan the QR code with the Camera app, or paste the link below.")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
                }

                if let link = store.pendingLink {
                    Section("From the QR code") {
                        LabeledContent("Mac", value: link.url.absoluteString)
                        LabeledContent("Code", value: link.code)
                        LabeledContent("Certificate", value: link.fingerprint.map { String($0.prefix(16)) + "…" } ?? "none (plain HTTP)")
                    }
                } else {
                    Section("Pairing link") {
                        TextField("shephrd-mobile://pair?…", text: $linkText, axis: .vertical)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .font(.footnote.monospaced())
                        Button("Paste from clipboard") { linkText = UIPasteboard.general.string ?? "" }
                    }
                    Section {
                        TextField("Mac address (https://192.168.1.5:4849)", text: $address)
                            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        TextField("Code (ABCDE-FGHJK)", text: $code)
                            .textInputAutocapitalization(.characters).autocorrectionDisabled()
                        TextField("Certificate fingerprint (from the link)", text: $fingerprint)
                            .textInputAutocapitalization(.never).autocorrectionDisabled().font(.footnote.monospaced())
                    } header: {
                        Text("Or enter by hand")
                    }
                }

                Section("This phone") {
                    TextField("Name shown on the Mac", text: $deviceName)
                }

                Section {
                    Button {
                        Task { await pair() }
                    } label: {
                        HStack {
                            Text("Pair")
                            if busy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(busy || resolvedLink == nil)
                    if store.pendingLink != nil {
                        Button("Cancel", role: .cancel) { store.pendingLink = nil }
                    }
                } footer: {
                    if let failure { Text(failure).foregroundStyle(Palette.destructive) }
                }
            }
            .navigationTitle("Shephrd")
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
