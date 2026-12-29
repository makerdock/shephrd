import AppKit
import SwiftUI

/// A command or link to copy: the text on one line (selectable, mono by default) and a Copy button that reads "Copied"
/// for a moment after a click, so the copy is visible without a toast (onboarding has no `AppStore` to show one).
struct CopyField: View {
    var text: String
    /// A caption above the field, like "On the server".
    var label: String? = nil
    var mono = true
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let label { Text(label).font(Theme.font(11, .medium)).foregroundStyle(Theme.textFaint) }
            HStack(spacing: 8) {
                Text(text).font(mono ? Theme.mono(12) : Theme.font(12)).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(text)
                Button(action: copy) {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(Theme.font(11.5, .medium)).foregroundStyle(copied ? Theme.textStrong : Theme.text)
                        .padding(.horizontal, 8).frame(height: 22)
                        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Theme.ink1))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Copy to the clipboard")
                .accessibilityLabel(copied ? "Copied" : "Copy \(text)")
            }
            .padding(.leading, 10).padding(.trailing, 5).padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(Theme.ink1))
            .motion(Motion.quick, value: copied)
        }
    }

    private func copy() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.6))
            copied = false
        }
    }
}

/// The commands that open a pairing code from a shell on the server (`scripts/pair.ts`). `shephrd` is the wrapper the
/// VPS install links onto PATH; `npm run pair` works in any checkout. The `--` matters: without it npm keeps `--scope`.
enum PairCommand {
    static func cli(mac: Bool) -> String { mac ? "shephrd pair --scope full" : "shephrd pair" }
    static func npm(mac: Bool) -> String { mac ? "npm run pair -- --scope full" : "npm run pair" }
    /// For a box with no Shephrd yet (or no `shephrd` on PATH): downloads `deploy/vps/install.sh` and runs it (the URL
    /// `deploy/vps/cloud-init.yaml` uses). Saved to a file first, not piped: the script reads secrets from a stdin
    /// that is not a terminal. It is idempotent, and its first full install prints the Mac's pairing link itself.
    static let install = "curl -fsSL https://raw.githubusercontent.com/makerdock/shephrd/main/deploy/vps/install.sh -o shephrd-install.sh && sudo bash shephrd-install.sh"
}

/// Numbered steps for getting a pairing code from a shell on the server, each command one click to copy.
struct PairCommandSteps: View {
    /// A Mac (full-scope, `shephrd://pair`) code, or a phone one.
    var mac: Bool
    /// The last step: what to do with the link the command prints.
    var then: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            step(1, "On the server, run:") {
                CopyField(text: PairCommand.cli(mac: mac))
                CopyField(text: PairCommand.npm(mac: mac), label: "Or, in the server's Shephrd folder")
                // A box that has no Shephrd yet (a new remote server) has neither command: this one puts it there.
                CopyField(text: PairCommand.install, label: "No shephrd there yet? Install it first (Ubuntu or Debian)")
            }
            step(2, then) { EmptyView() }
        }
    }

    private func step<Content: View>(_ n: Int, _ title: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text("\(n)").font(Theme.font(11, .semibold)).foregroundStyle(Theme.textStrong)
                .frame(width: 18, height: 18).background(Circle().fill(Theme.ink1))
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true).padding(.top, 1)
                content()
            }
        }
    }
}
