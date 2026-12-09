import AppKit
import SwiftUI

/// Onboarding's first question, in place of the whole window (`ServerWindow`, while `StoreRegistry.needsOnboarding`):
/// how this Mac runs Shephrd (`MacMode`).
///
/// - **Connect to a server**: pair with a remote Shephrd server as a full-scope device, the same pairing the iPhone uses
///   (a `shephrd://pair` link from `shephrd pair --scope full` on the box, its QR code's text, or the address, code and
///   certificate fingerprint typed in). This Mac then runs no server and needs no herdr.
/// - **Run locally on this Mac**: today's app, on the server at 127.0.0.1:4848.
///
/// Shown on a fresh install, and in client mode once the last paired server is removed. Nothing here talks to any server
/// but the one being paired.
///
/// Aqua redesign: the two answers are hairline cards (radius 18); the picked one has an ink border and an ink radio.
/// The pairing form opens under "Connect" through `Motion`; the footer's button is the ink capsule.
struct MacModeView: View {
    @Environment(StoreRegistry.self) private var registry
    @Environment(\.renderingSnapshot) private var rendering

    enum Choice: Equatable { case connect, local }

    @State private var choice: Choice?
    @State private var link = ""
    @State private var byHand = false
    @State private var address = ""
    @State private var code = ""
    @State private var fingerprint = ""
    @State private var busy = false
    @State private var error: String?

    /// Off-screen renders start in a given state.
    init(choice: Choice? = nil, link: String = "", byHand: Bool = false, address: String = "", code: String = "", error: String? = nil) {
        _choice = State(initialValue: choice)
        _link = State(initialValue: link)
        _byHand = State(initialValue: byHand)
        _address = State(initialValue: address)
        _code = State(initialValue: code)
        _error = State(initialValue: error)
    }

    /// What Pair would redeem: the pasted link, or the fields typed in by hand.
    private var target: ServerPairLink? {
        if byHand {
            guard case .ready(let url, let code, let fp) = ManualPairEntry.read(address: address, code: code, fingerprint: fingerprint) else { return nil }
            return ServerPairLink(url: url, code: code, fingerprint: fp, name: nil)
        }
        return ServerPairLink(text: link)
    }

    var body: some View {
        HStack(spacing: 0) {
            picture
                .frame(width: 460)
                .frame(maxHeight: .infinity)
                .background(Theme.canvas)
            Rectangle().fill(Theme.line).frame(width: 1)
            VStack(spacing: 0) {
                WindowDragArea().frame(height: 52)
                if rendering { options.frame(maxHeight: .infinity, alignment: .top) } else { ScrollView { options } }
                footer
            }
            .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.surface)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas)
        // A `shephrd://pair` link opened while this is up (`StoreRegistry.openExternal`, `ServerWindow`).
        .onChange(of: registry.pendingPairLink) { take() }
        .onAppear { take() }
    }

    private var picture: some View {
        VStack(alignment: .leading, spacing: 0) {
            WindowDragArea().frame(height: 52)
            Spacer(minLength: 20)
            FoldView(dots: FlockLayout.dots(for: nil, entering: false), hovered: nil)
                .padding(.leading, -12)
            Spacer(minLength: 20)
            VStack(alignment: .leading, spacing: 12) {
                Text("How should this Mac run Shephrd?")
                    .font(Theme.font(46, .bold)).tracking(-2.1)
                    .foregroundStyle(Theme.textStrong)
                    .lineLimit(3).minimumScaleFactor(0.7)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Text("Drive a Shephrd server you already run, like your iPhone does, or run the server and its agents on this Mac. You can change it later in Settings.")
                    .font(Theme.font(15)).foregroundStyle(Theme.text).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.bottom, 44)
        }
        .padding(.horizontal, 40)
    }

    private var options: some View {
        VStack(alignment: .leading, spacing: 14) {
            card(.connect, glyph: "cloud", title: "Connect to a server",
                 detail: "This Mac is only a client: no server or herdr runs here. Agents, repos and worktrees stay on the server, reached over your network or Tailscale.")
            if choice == .connect { pairForm.motionTransition(Motion.item) }
            card(.local, glyph: "laptopcomputer", title: "Run locally on this Mac",
                 detail: "The server and herdr run on this Mac (scripts/install-launchd.sh in the Shephrd checkout), and agents work in repos here. You can still pair remote servers next to it.")
            if let error {
                Text(error).font(Theme.font(13)).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    .motionTransition(Motion.item)
            }
        }
        .frame(maxWidth: 560, alignment: .leading)
        .padding(.horizontal, 40)
        .padding(.top, 28)
        .padding(.bottom, 32)
        .frame(maxWidth: .infinity)
        // (Was `.easeOut(duration: 0.15)`; now the app's one curve, for the choice, the form's two modes and an error.)
        .motion(Motion.standard, value: choice)
        .motion(Motion.standard, value: byHand)
        .motion(Motion.standard, value: error)
    }

    private func card(_ c: Choice, glyph: String, title: String, detail: String) -> some View {
        let picked = choice == c
        return Button { choice = c; error = nil } label: {
            HStack(alignment: .top, spacing: 14) {
                Image(systemName: glyph).font(.system(size: 18, weight: .medium))
                    .foregroundStyle(picked ? Theme.textStrong : Theme.icon).frame(width: 26, height: 26)
                VStack(alignment: .leading, spacing: 5) {
                    Text(title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    Text(detail).font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Image(systemName: picked ? "largecircle.fill.circle" : "circle")
                    .font(.system(size: 15)).foregroundStyle(picked ? Theme.ink : Theme.iconFaint)
            }
            .padding(.horizontal, 20).padding(.vertical, 18)
            .frame(maxWidth: .infinity, alignment: .leading)
            // (Was a filled card with an accent border when picked; selection is ink now, on the hairline card.)
            .folioCard()
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.ink, lineWidth: 1.5).opacity(picked ? 1 : 0))
            .contentShape(Rectangle())
        }
        .buttonStyle(MacModeCardStyle())
        .accessibilityAddTraits(picked ? .isSelected : [])
    }

    /// The pairing link, or the three fields by hand.
    private var pairForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("On the server, run `shephrd pair --scope full` (or `npm run pair -- --scope full` in its checkout), or open Settings → Phone → Pair a Mac on a Mac already connected to it. Open the shephrd://pair link it gives, or paste it here. Over Tailscale the link must name the server's ts.net address (SHEPHRD_REMOTE_HOSTNAMES): macOS refuses its certificate on a bare 100.x address.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
            if byHand {
                TextField("Address, like https://box.tailnet.ts.net:4849", text: $address).font(Theme.mono(12)).folioField()
                TextField("Pairing code", text: $code).font(Theme.mono(12)).folioField()
                TextField("Certificate fingerprint (SHA-256, for https)", text: $fingerprint).font(Theme.mono(12)).folioField()
                if !ManualPairEntry.isEmpty(address: address, code: code, fingerprint: fingerprint),
                   let hint = ManualPairEntry.read(address: address, code: code, fingerprint: fingerprint).hint {
                    Text(hint).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                }
            } else {
                HStack(spacing: 8) {
                    TextField("shephrd://pair?url=…&code=…&fp=…", text: $link)
                        .font(Theme.mono(12)).folioField()
                        .onSubmit(pair)
                    Button("Paste") { link = NSPasteboard.general.string(forType: .string) ?? link }.buttonStyle(FolioButtonStyle())
                }
                if let target {
                    Text("\(target.name ?? "Server") at \(target.url.host ?? "")\(target.url.port.map { ":\($0)" } ?? "")\(target.fingerprint == nil ? " (plain HTTP, not pinned)" : ", certificate pinned")")
                        .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                } else if !link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(ServerPairing.Failure.badLink.errorDescription ?? "").font(Theme.font(11.5)).foregroundStyle(Theme.warning)
                }
            }
            Button(byHand ? "Paste a link instead" : "Enter the address and code by hand") { byHand.toggle(); error = nil }
                .buttonStyle(FolioButtonStyle(kind: .ghost, height: 26)).padding(.leading, -8)
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).fill(Theme.canvas))
    }

    private var footer: some View {
        HStack(spacing: 12) {
            Text(footerNote).font(Theme.font(13)).foregroundStyle(Theme.text)
                .motion(Motion.standard, value: choice)
            Spacer()
            if busy { Spinner(size: 13).motionTransition(Motion.item) }
            // (`FolioButtonStyle` dims a disabled button itself; the old 0.35 opacity is gone.)
            switch choice {
            case .connect:
                Button(busy ? "Pairing…" : "Pair and connect", action: pair)
                    .buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).keyboardShortcut(.defaultAction)
                    .disabled(target == nil || busy)
            case .local:
                Button("Run locally") { registry.runLocally() }
                    .buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).keyboardShortcut(.defaultAction)
            case nil:
                Button("Continue") {}.buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).disabled(true)
            }
        }
        .motion(Motion.standard, value: busy)
        .frame(maxWidth: 560)
        .padding(.horizontal, 40)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    private var footerNote: String {
        switch choice {
        case .connect: return "The server lists this Mac as a full-access device. Revoke it there any time."
        case .local: return "Needs the Shephrd server installed on this Mac."
        case nil: return "Pick one to continue."
        }
    }

    private func take() {
        guard let pending = registry.pendingPairLink else { return }
        registry.pendingPairLink = nil
        choice = .connect
        byHand = false
        link = Self.text(pending)
        pair()
    }

    /// The link as text again, for the field.
    static func text(_ l: ServerPairLink) -> String {
        var c = URLComponents()
        c.scheme = "shephrd"
        c.host = "pair"
        c.queryItems = [URLQueryItem(name: "url", value: l.url.absoluteString), URLQueryItem(name: "code", value: l.code)]
            + (l.fingerprint.map { [URLQueryItem(name: "fp", value: $0)] } ?? [])
            + (l.name.map { [URLQueryItem(name: "name", value: $0)] } ?? [])
        return c.string ?? ""
    }

    private func pair() {
        guard let target, !busy, !rendering else { return }
        busy = true
        error = nil
        Task {
            let problem = await registry.connectAsClient(target)
            busy = false
            error = problem
        }
    }
}

/// The answer cards' press and hover: the card lifts a point under the pointer and dims while pressed.
private struct MacModeCardStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .offset(y: hovering ? -1 : 0)
                .opacity(configuration.isPressed ? 0.8 : 1)
                .motion(Motion.quick, value: hovering)
                .motion(Motion.quick, value: configuration.isPressed)
        }
    }
}
