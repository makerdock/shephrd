import AppKit
import SwiftUI

/// The sidebar header's server switcher: this window's server name and host (a laptop glyph for This Mac, a cloud for a
/// remote box, a warning when it needs pairing again or its pairing runs out within `PairExpiry.warnDays`). Its menu moves this window to another server (the other windows
/// stay where they are, `WindowServerActions`), opens a server in a new window, pairs a new one (`PairServerSheet`) and
/// revokes and forgets paired ones ("Revoke and forget…": the server revokes this Mac's token first; unreachable → "Forget anyway"). "Re-pair <name>…" opens the pair sheet bound to the active server (`PairServerSheet(replacing:)`).
/// Removing the last server in client mode says the window goes back to onboarding. Off a window (the harnesses) it swaps the store instead (`AppStore.switchServer(to:)`).
///
/// In the sidebar (`opensMachines`) the header is also the Machines entry (⌘⇧M): the server's name opens the Machines
/// page and is the selected sidebar row while that page shows, and the menu hangs off the chevron at its trailing edge.
/// Elsewhere (the setup screen) the whole label is the menu.
struct ServerSwitcher: View {
    @Environment(AppStore.self) private var store
    /// The sidebar's header: clicking the server opens the Machines page, and the chevron holds the menu.
    var opensMachines = false
    @Environment(\.windowServer) private var windowServer
    @State private var showPair = false
    /// The server "Re-pair…" is for; nil pairs a new one.
    @State private var repairing: ServerConnection?
    @State private var confirmRemove: ServerConnection?
    /// A server the revoke couldn't reach: offered "Forget anyway", with why and how long its token stays valid.
    @State private var unreachable: (server: ServerConnection, reason: String)?

    var body: some View {
        let active = store.server
        Group {
            if opensMachines {
                let selected = ShellRoute.sidebarSelection(store) == "machines"
                Button { store.openMachines() } label: {
                    ServerSwitcherLabel(active: active, selected: selected)
                }
                .buttonStyle(SidebarRowStyle(selected: selected))
                .help("Machines: servers, paired devices, Instabox boxes and NoMac (⇧⌘M)")
                .accessibilityLabel("Machines, server: \(active.name)")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .overlay(alignment: .trailing) {
                    // The label draws the chevron (a borderless `Menu` tints its own label, which left it white on the
                    // selected row's ink), so the menu's button sits over it, all but invisible.
                    Menu { menuItems(active) } label: {
                        Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold))
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .frame(width: 26, height: 26)
                    .contentShape(Rectangle())
                    .opacity(0.02)
                    .help("Switch server, or pair this Mac with a remote one")
                    .disabled(store.demo)
                    .accessibilityLabel("Switch server: \(active.name)")
                }
            } else {
                Menu { menuItems(active) } label: {
                    ServerSwitcherLabel(active: active)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .help("Switch server, or pair this Mac with a remote one")
                .disabled(store.demo)
                .accessibilityLabel("Server: \(active.name)")
            }
        }
        .sheet(isPresented: $showPair) { PairServerSheet(replacing: repairing) }
        .confirmationDialog(
            "Revoke and forget \(confirmRemove?.name ?? "this server")?",
            isPresented: Binding(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }),
            presenting: confirmRemove
        ) { c in
            Button("Revoke and forget", role: .destructive) { revokeAndForget(c) }
        } message: { c in
            Text(Self.removeMessage(c, store.connections))
        }
        .confirmationDialog(
            "Couldn't reach \(unreachable?.server.name ?? "the server")",
            isPresented: Binding(get: { unreachable != nil }, set: { if !$0 { unreachable = nil } }),
            presenting: unreachable
        ) { u in
            Button("Forget anyway", role: .destructive) { store.removeServer(u.server.id) }
        } message: { u in
            Text(Self.unreachableMessage(u.server, reason: u.reason))
        }
    }

    /// The switcher's menu: the servers, "Open in New Window", re-pair, pair and "Revoke and forget".
    @ViewBuilder
    private func menuItems(_ active: ServerConnection) -> some View {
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
        if Self.offersRepair(active) {
            Button("Re-pair \(active.name)…") { repairing = active; showPair = true }
        }
        Button("Pair a Server…") { repairing = nil; showPair = true }
        let remotes = store.connections.remotes
        if !remotes.isEmpty {
            Menu("Revoke and forget") {
                ForEach(remotes) { c in Button(c.name) { confirmRemove = c } }
            }
        }
    }

    private func revokeAndForget(_ c: ServerConnection) {
        Task {
            let outcome = await store.revokeAndForgetServer(c.id)
            if case .failed(let reason) = outcome { unreachable = (c, reason) }
        }
    }

    private func switchTo(_ id: String) {
        if let windowServer { windowServer.switchTo(id) } else { store.switchServer(to: id) }
    }

    static func glyph(_ c: ServerConnection) -> String {
        if c.wantsRepair { return "exclamationmark.icloud" }
        return c.isRemote ? "cloud" : "laptopcomputer"
    }

    static func title(_ c: ServerConnection, active: Bool, now: Date = Date()) -> String {
        let note = c.needsRepair ? " (pair again)" : c.expiry(now: now).map { " (\($0.text.lowercased()))" } ?? ""
        return (active ? "✓ " : "") + c.name + (c.isRemote ? " · \(c.hostLabel)" : "") + note
    }

    /// "Re-pair <name>…" in the menu: a remote server that refused the token or whose pairing runs out soon.
    static func offersRepair(_ c: ServerConnection, now: Date = Date()) -> Bool {
        c.isRemote && (c.needsRepair || c.expiry(now: now) != nil)
    }

    /// The remove confirmation's message. In client mode the last server going takes the window back to onboarding.
    @MainActor
    static func removeMessage(_ c: ServerConnection, _ connections: ConnectionStore) -> String {
        if connections.removingLeavesNoServer(c.id) {
            return "\(c.name) is the only server this Mac connects to. This asks the server to revoke this Mac's token, forgets it, and takes this Mac back to the setup screen (pair a server or run one locally)."
        }
        return "This asks the server to revoke this Mac's token, then this Mac forgets the server. Pair again with a new code to come back."
    }

    /// The dialog when the server can't be asked: forgetting anyway leaves the token valid on the server.
    static func unreachableMessage(_ c: ServerConnection, reason: String, now: Date = Date()) -> String {
        "\(reason), so its copy of this Mac's token wasn't revoked. \(ServerRevoke.staysValidNote(expiresAt: c.expiresAt)) Forget anyway removes it from this Mac only; revoke the device on the server later (Machines or Settings → Phone)."
    }
}

/// The switcher's button: the active server's glyph, name and host (or "Needs pairing again", or the expiry warning).
/// Its own view so the off-screen render (`--render-server-switcher`) can draw it: `ImageRenderer` can't draw a `Menu`.
struct ServerSwitcherLabel: View {
    var active: ServerConnection
    var now = Date()
    /// The sidebar's selected (ink) row, while the Machines page shows: paper text.
    var selected = false

    var body: some View {
        let expiry = active.expiry(now: now)
        let warn = active.needsRepair || expiry != nil
        HStack(spacing: 8) {
            Image(systemName: ServerSwitcher.glyph(active))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(warn ? (expiry == .expired ? Theme.destructive : Theme.warning) : selected ? Theme.onInk : Theme.icon)
                .frame(width: 14)
            VStack(alignment: .leading, spacing: 1) {
                Text(active.name).font(Theme.font(12.5, .medium)).foregroundStyle(SidebarRowInk.title(selected)).lineLimit(1)
                Text(active.needsRepair ? "Needs pairing again" : expiry?.text ?? active.hostLabel)
                    .font(Theme.font(11))
                    .foregroundStyle(warn ? (expiry == .expired ? Theme.destructive : Theme.warning) : selected ? SidebarRowInk.detail(true) : Theme.textFaint)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold))
                .foregroundStyle(selected ? Theme.onInk.opacity(0.72) : Theme.iconFaint)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .contentShape(Rectangle())
    }
}

/// "Pair a Server…": paste a `shephrd://pair?url&code&fp&name` link (from `shephrd pair --scope full` on the box — shown as
/// `PairCommandSteps`, each command one click to copy — from Settings → Phone → Pair a Mac on a Mac already connected
/// to it, or the QR code's text). Redeeming it adds the
/// connection and switches to it. Opening the link from outside does the same.
///
/// With `replacing` it re-pairs that server instead (the offline banner's and the switcher's "Re-pair…"): it names the
/// server it replaces, and the new pairing only swaps that connection's URL, certificate, token and expiry
/// (`AppStore.repair(_:replacing:)`). A code that turns out to be for another server (`RepairMatch`) replaces nothing:
/// the sheet warns and offers to add it as a server of its own.
struct PairServerSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var replacing: ServerConnection?
    @State private var text = ""
    @State private var busy = false
    @State private var error: String?
    /// A re-pair whose code was for another server: kept so "Add as Another Server" needs no second code.
    @State private var other: (ServerConnection, String)?
    @State private var otherWarning: String?

    init(replacing: ServerConnection? = nil, text: String = "", otherWarning: String? = nil) {
        self.replacing = replacing
        _text = State(initialValue: text)
        _otherWarning = State(initialValue: otherWarning)
    }

    private var link: ServerPairLink? { ServerPairLink(text: text) }

    /// The other way to get a code, after the CLI steps (`PairCommandSteps`): the app on a Mac already connected to it.
    static let fromAnotherMac = "A Mac already connected to the server can make the link too: Settings → Phone → Pair a Mac."

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let replacing {
                Text("Re-pair \(replacing.name)").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
                Text("This replaces \(replacing.name)'s address (now \(replacing.hostLabel)), certificate and token. Its Workspaces and windows stay.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Pair a server").font(Theme.font(17, .semibold)).foregroundStyle(Theme.textStrong)
                Text("The link carries the server's certificate fingerprint; a server that doesn't match it is refused.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            PairCommandSteps(mac: true, then: "Paste the shephrd://pair link it prints here:")
            TextField("shephrd://pair?url=…&code=…&fp=…", text: $text)
                .textFieldStyle(.roundedBorder)
                .font(Theme.mono(12))
                .onSubmit(pair)
            if let link {
                Text("\(link.name ?? "Server") at \(link.url.host ?? "")\(link.url.port.map { ":\($0)" } ?? "")\(link.fingerprint == nil ? " (plain HTTP, not pinned)" : "")")
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                // The link's name is only a hint (the server's id is checked after redeeming), but a different one is
                // worth a look before the code is spent.
                if let replacing, let name = link.name, name != replacing.name, name != replacing.server?.name {
                    Text("This link names \(name), not \(replacing.name). If it's another server, nothing is replaced.")
                        .font(Theme.font(11.5)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true)
                }
            } else if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(ServerPairing.Failure.badLink.errorDescription ?? "").font(Theme.font(11.5)).foregroundStyle(Theme.warning)
            }
            if let otherWarning {
                Label(otherWarning, systemImage: "exclamationmark.triangle.fill")
                    .font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true)
            }
            if let error {
                Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            }
            Text(Self.fromAnotherMac).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("Paste") { text = NSPasteboard.general.string(forType: .string) ?? text }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                if otherWarning != nil {
                    Button("Add as Another Server", action: adoptOther).disabled(other == nil)
                } else {
                    Button(busy ? "Pairing…" : replacing == nil ? "Pair" : "Re-pair", action: pair)
                        .keyboardShortcut(.defaultAction)
                        .disabled(link == nil || busy)
                }
            }
        }
        .padding(22)
        .frame(width: 480)
        // A new link is a new attempt: the last one's warning no longer applies.
        .onChange(of: text) { otherWarning = nil; other = nil }
    }

    private func pair() {
        guard let link, !busy else { return }
        busy = true
        error = nil
        Task {
            if let replacing {
                switch await store.repair(link, replacing: replacing.id) {
                case .done: dismiss()
                case .failed(let problem): error = problem
                case .otherServer(let c, let token, let warning):
                    other = (c, token)
                    otherWarning = warning
                }
            } else if let problem = await store.pair(link) {
                error = problem
            } else {
                dismiss()
            }
            busy = false
        }
    }

    private func adoptOther() {
        guard let other else { return }
        if let problem = store.adopt(other.0, token: other.1) { error = problem } else { dismiss() }
    }
}
