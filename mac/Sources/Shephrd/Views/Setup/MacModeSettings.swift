import SwiftUI

/// Settings → General, first row: how this Mac runs Shephrd (`MacMode`), and the one switch to the other mode.
/// Local is only turned on here by an explicit, confirmed press. Client mode needs a paired server to land on: with none,
/// the windows show onboarding's "Connect to a server".
/// Aqua redesign: the switch is an outlined capsule (it changes nothing until the confirm is answered).
struct MacModeSettings: View {
    @Environment(StoreRegistry.self) private var registry
    @State private var confirm: MacMode?

    var body: some View {
        let mode = registry.connections.mode ?? .local
        let remotes = registry.connections.remotes
        SettingsSection(title: "This Mac", footer: Self.explain(mode, remotes: remotes.map(\.name))) {
            SettingsRow(icon: mode == .client ? "laptopcomputer.and.iphone" : "server.rack", title: mode == .client ? "Client only" : "Runs a server") {
                Button(mode == .client ? "Run a Server on This Mac…" : "Use as a Client Only…") { confirm = mode == .client ? .local : .client }
                    .buttonStyle(FolioButtonStyle())
                    .disabled(registry.demo)
            }
        }
        .motion(Motion.standard, value: mode)
        .confirmationDialog(confirm.map(Self.confirmTitle) ?? "", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }),
                            presenting: confirm) { target in
            Button(target == .local ? "Run Locally" : "Use as Client Only") {
                if target == .local { registry.runLocally() } else { registry.setMode(.client) }
            }
        } message: { target in
            Text(Self.confirmMessage(target, remotes: remotes.map(\.name)))
        }
    }

    static func explain(_ mode: MacMode, remotes: [String]) -> String {
        switch mode {
        case .client:
            let on = remotes.isEmpty ? "No server is paired yet." : "Connected to \(remotes.joined(separator: ", "))."
            return "\(on) Nothing runs or is checked on this Mac: no local server, no herdr, no app updates through a local server."
        case .local:
            return "The Shephrd server and herdr run on this Mac (127.0.0.1:4848). Paired remote servers sit next to it in the server switcher."
        }
    }

    static func confirmTitle(_ target: MacMode) -> String {
        target == .local ? "Run a Shephrd server on this Mac?" : "Use this Mac as a client only?"
    }

    static func confirmMessage(_ target: MacMode, remotes: [String]) -> String {
        switch target {
        case .local:
            return "This Mac appears in the server switcher and the app connects to 127.0.0.1:4848. The server must be installed here: scripts/install-launchd.sh in the Shephrd checkout."
        case .client:
            let land = remotes.first.map { "Windows on This Mac move to \($0)." } ?? "No server is paired yet: the window asks you to connect to one."
            return "\(land) The app stops talking to the server on this Mac. It is not uninstalled; to remove it, run scripts/uninstall-launchd.sh in the Shephrd checkout."
        }
    }
}
