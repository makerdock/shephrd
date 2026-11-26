import AppKit
import SwiftUI

/// The sidebar header's server switcher: this window's server name and host (a laptop glyph for This Mac, a cloud for a
/// remote box, a warning when it needs pairing again). Its menu moves this window to another server (the other windows
/// stay where they are, `WindowServerActions`), opens a server in a new window, pairs a new one (`PairServerSheet`) and
/// removes paired ones. Off a window (the harnesses) it swaps the store instead (`AppStore.switchServer(to:)`).
struct ServerSwitcher: View {
    @Environment(AppStore.self) private var store
    @Environment(\.windowServer) private var windowServer
    @State private var showPair = false
    @State private var confirmRemove: ServerConnection?

    var body: some View {
        let active = store.server
        Menu {
            ForEach(store.connections.connections) { c in
                Button { switchTo(c.id) } label: {
                    Label(Self.title(c, active: c.id == active.id), systemImage: Self.glyph(c))
                }
            }
            if let windowServer, store.connections.connections.count > 1 {
                Menu("Open in New Window") {
                    ForEach(store.connections.connections) { c in
                        Button(Self.title(c, active: false)) { windowServer.openInNewWindow(c.id) }
                    }
                }
            }
            Divider()
            if active.needsRepair {
                Button("Pair \(active.name) Again…") { showPair = true }
            }
            Button("Pair a Server…") { showPair = true }
            let remotes = store.connections.remotes
            if !remotes.isEmpty {
                Menu("Remove") {
                    ForEach(remotes) { c in Button(c.name) { confirmRemove = c } }
                }
            }
        } label: {
            ServerSwitcherLabel(active: active)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .help("Switch server, or pair this Mac with a remote one")
        .disabled(store.demo)
        .accessibilityLabel("Server: \(active.name)")
        .sheet(isPresented: $showPair) { PairServerSheet() }
        .confirmationDialog(
            "Remove \(confirmRemove?.name ?? "this server")?",
            isPresented: Binding(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }),
            presenting: confirmRemove
        ) { c in
            Button("Remove", role: .destructive) { store.removeServer(c.id) }
        } message: { _ in
            Text("This Mac forgets the server and its token. Pair again with a new code to come back.")
        }
    }

    private func switchTo(_ id: String) {
        if let windowServer { windowServer.switchTo(id) } else { store.switchServer(to: id) }
    }

    static func glyph(_ c: ServerConnection) -> String {
        if c.needsRepair { return "exclamationmark.icloud" }
        return c.isRemote ? "cloud" : "laptopcomputer"
    }

    static func title(_ c: ServerConnection, active: Bool) -> String {
        (active ? "✓ " : "") + c.name + (c.isRemote ? " · \(c.hostLabel)" : "") + (c.needsRepair ? " (pair again)" : "")
    }
}

/// The switcher's button: the active server's glyph, name and host (or "Needs pairing again"). Its own view so the
/// off-screen render (`--render-server-switcher`) can draw it: `ImageRenderer` can't draw a `Menu`.
struct ServerSwitcherLabel: View {
    var active: ServerConnection

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: ServerSwitcher.glyph(active))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(active.needsRepair ? Theme.warning : Theme.icon)
                .frame(width: 14)
            VStack(alignment: .leading, spacing: 1) {
                Text(active.name).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text(active.needsRepair ? "Needs pairing again" : active.hostLabel)
                    .font(Theme.font(11)).foregroundStyle(active.needsRepair ? Theme.warning : Theme.textFaint).lineLimit(1)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.iconFaint)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .contentShape(Rectangle())
    }
}

/// "Pair a Server…": paste a `shephrd://pair?url&code&fp&name` link (from `npm run pair` on the box, or the QR code's
/// text). Redeeming it adds the connection and switches to it. Opening the link from outside does the same.
struct PairServerSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var busy = false
    @State private var error: String?

    private var link: ServerPairLink? { ServerPairLink(text: text) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Pair a server").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
            Text("On the server, run `npm run pair` and paste the shephrd://pair link it prints. The link carries the server's certificate fingerprint; a server that doesn't match it is refused.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            TextField("shephrd://pair?url=…&code=…&fp=…", text: $text)
                .textFieldStyle(.roundedBorder)
                .font(Theme.mono(12))
                .onSubmit(pair)
            if let link {
                Text("\(link.name ?? "Server") at \(link.url.host ?? "")\(link.url.port.map { ":\($0)" } ?? "")\(link.fingerprint == nil ? " (plain HTTP, not pinned)" : "")")
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
            } else if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(ServerPairing.Failure.badLink.errorDescription ?? "").font(Theme.font(11.5)).foregroundStyle(Theme.warning)
            }
            if let error {
                Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button("Paste") { text = NSPasteboard.general.string(forType: .string) ?? text }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(busy ? "Pairing…" : "Pair", action: pair)
                    .keyboardShortcut(.defaultAction)
                    .disabled(link == nil || busy)
            }
        }
        .padding(22)
        .frame(width: 480)
    }

    private func pair() {
        guard let link, !busy else { return }
        busy = true
        error = nil
        Task {
            let problem = await store.pair(link)
            busy = false
            if let problem { error = problem } else { dismiss() }
        }
    }
}
