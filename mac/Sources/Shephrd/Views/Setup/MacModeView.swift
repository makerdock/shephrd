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
///
/// Onboarding pass: a fresh install is welcomed first (the mark assembles, then the three steps ahead and one button);
/// "Get started" sends the flock out to the grass and asks the question. The answers are in plain words, "On this
/// Mac" first, and each opens what it needs under itself: the install command and a live check for the local server,
/// or the pairing form. Client mode with no server left skips the welcome. Layout and rail: `OnboardingKit.swift`.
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
    /// "Get started" was pressed (or there is nothing to welcome): the question shows.
    @State private var started: Bool
    /// The welcome's mark has assembled: the flock walked in under the crook.
    @State private var assembled: Bool
    /// The welcome step under the pointer: its dot hops.
    @State private var hoveredStep: Int?
    /// The local server's LaunchAgent is on this Mac (looked for while "On this Mac" is picked).
    @State private var serverInstalled: Bool
    /// The Tailscale note under the pairing form is open.
    @State private var showTailscale = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Off-screen renders start in a given state.
    init(welcome: Bool = true, choice: Choice? = nil, link: String = "", byHand: Bool = false, address: String = "", code: String = "",
         error: String? = nil, serverInstalled: Bool = false) {
        _started = State(initialValue: !welcome || choice != nil)
        _assembled = State(initialValue: false)
        _serverInstalled = State(initialValue: serverInstalled)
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

    /// The welcome shows once, on a fresh install: client mode that lost its last server already knows the app.
    private var welcoming: Bool { !started && registry.connections.mode == nil }

    var body: some View {
        OnboardingStage {
            picture
        } content: {
            OnboardingRailRow(current: welcoming ? nil : .place)
            if welcoming {
                welcome.frame(maxHeight: .infinity, alignment: .top).transition(.opacity)
            } else if rendering {
                options.frame(maxHeight: .infinity, alignment: .top)
            } else {
                ScrollView { options }.transition(.opacity)
            }
            footer
        }
        .motion(Motion.page, value: welcoming)
        // A `shephrd://pair` link opened while this is up (`StoreRegistry.openExternal`, `ServerWindow`).
        .onChange(of: registry.pendingPairLink) { take() }
        .onAppear { take() }
        // The mark assembles a beat after the window shows: the flock walks in under the crook.
        .task {
            guard !assembled else { return }
            if !rendering, !reduceMotion { try? await Task.sleep(for: .milliseconds(450)) }
            assembled = true
        }
        // "On this Mac" is picked: look for the local server until it is there.
        .task(id: choice) {
            guard choice == .local, !rendering else { return }
            while !Task.isCancelled {
                let found = MacMode.launchAgentInstalled()
                if found != serverInstalled { serverInstalled = found }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
        }
    }

    /// The flock: the logo while welcoming (once it has assembled), out on the grass for the question.
    private var flock: [FoldDot] {
        FlockLayout.dots(all: welcoming && (assembled || rendering) ? .fold : .out)
    }

    private var picture: some View {
        OnboardingPicture(
            dots: flock, hovered: welcoming ? hoveredStep : nil, showLabels: !welcoming,
            title: welcoming ? "Many agents. One shepherd." : "Where should your agents run?",
            detail: welcoming
                ? "Shephrd watches every coding agent you run and calls you only when one of them needs you."
                : "On this Mac, or on a Shephrd server you already run. You can change it later in Settings."
        ) {
            WindowDragArea().frame(height: 52)
        }
    }

    // MARK: Welcome

    /// What is ahead, before anything is asked: three steps, each one line.
    private var welcome: some View {
        VStack(alignment: .leading, spacing: 0) {
            FolioSectionHead(title: "Three steps", note: "about two minutes")
                .onboardingReveal(0)
            welcomeStep(0, "Pick where your agents run", "This Mac, or a server you already run.")
            welcomeStep(1, "Sign in to GitHub and one coding agent", "Shephrd installs them. You only sign in.")
            welcomeStep(2, "Bring in your first repo", "Its agent starts on its own, ready for the first task.")
        }
        .frame(maxWidth: 560, alignment: .leading)
        .padding(.horizontal, 40)
        .padding(.top, 28)
        .frame(maxWidth: .infinity)
    }

    private func welcomeStep(_ i: Int, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 16) {
            Text("\(i + 1)").font(Theme.mono(13, .semibold)).foregroundStyle(hoveredStep == i ? Theme.textStrong : Theme.textFaint)
                .frame(width: 14, alignment: .leading)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                Text(detail).font(Theme.font(13)).foregroundStyle(Theme.text)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 18)
        // The row leans toward the pointer, and its dot hops under the crook.
        .offset(x: hoveredStep == i ? 4 : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .contentShape(Rectangle())
        .onHover { hoveredStep = $0 ? i : (hoveredStep == i ? nil : hoveredStep) }
        .motion(Motion.quick, value: hoveredStep)
        .accessibilityElement(children: .combine)
        .onboardingReveal(i + 1)
    }

    // MARK: The question

    private var options: some View {
        VStack(alignment: .leading, spacing: 14) {
            card(.local, glyph: "laptopcomputer", title: "On this Mac",
                 detail: "Agents work in the repos on this Mac. Pick this if your code lives here.")
            if choice == .local { localSteps.motionTransition(Motion.item) }
            card(.connect, glyph: "cloud", title: "On a server I already run",
                 detail: "Agents and repos stay on the server. This Mac only drives it, the way your iPhone does.")
            if choice == .connect { pairForm.motionTransition(Motion.item) }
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
        .motion(Motion.standard, value: serverInstalled)
        .motion(Motion.standard, value: showTailscale)
    }

    /// Under "On this Mac": the local server is here, or the one command that puts it here (the app never installs
    /// or starts it itself, `MacMode`).
    private var localSteps: some View {
        VStack(alignment: .leading, spacing: 10) {
            if serverInstalled {
                HStack(spacing: 10) {
                    FolioDot(kind: .ok)
                    Text("The Shephrd server is installed on this Mac.").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                }
                .motionTransition(Motion.item)
            } else {
                Text("This Mac needs the Shephrd server first. In your Shephrd checkout, run:")
                    .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
                CopyField(text: "scripts/install-launchd.sh")
                HStack(spacing: 8) {
                    Spinner(size: 12)
                    Text("Looking for it on this Mac…").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint)
                }
                .motionTransition(Motion.item)
            }
            Text("The server and herdr run here. You can still pair remote servers next to it.")
                .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).fill(Theme.canvas))
    }

    private func card(_ c: Choice, glyph: String, title: String, detail: String) -> some View {
        let picked = choice == c
        return Button { choice = c; error = nil } label: {
            HStack(alignment: .top, spacing: 14) {
                // The glyph stands on a tile, which turns ink when its card is picked.
                Image(systemName: glyph).font(.system(size: 16, weight: .medium))
                    .foregroundStyle(picked ? Theme.onInk : Theme.textStrong).frame(width: 38, height: 38)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(picked ? Theme.ink : Theme.ink2))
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
            PairCommandSteps(mac: true, then: "Open the shephrd://pair link it prints, or paste it below.")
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
            // The fine print stays one click away, so the form reads as two steps and a field.
            HStack(spacing: 4) {
                Button(byHand ? "Paste a link instead" : "Enter the address and code by hand") { byHand.toggle(); error = nil }
                    .buttonStyle(FolioButtonStyle(kind: .ghost, height: 26))
                Button(showTailscale ? "Hide the notes" : "Other ways, and Tailscale") { showTailscale.toggle() }
                    .buttonStyle(FolioButtonStyle(kind: .ghost, height: 26))
            }
            .padding(.leading, -8)
            if showTailscale {
                Text("A Mac already connected to the server can make the link too: Settings → Phone → Pair a Mac. Over Tailscale the link must name the server's ts.net address (SHEPHRD_REMOTE_HOSTNAMES): macOS refuses its certificate on a bare 100.x address.")
                    .font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).fill(Theme.canvas))
    }

    private var footer: some View {
        OnboardingFooter(note: footerNote) {
            if welcoming {
                Button("Get started", action: start)
                    .buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).keyboardShortcut(.defaultAction)
            } else {
                // Back to the welcome, on a fresh install only (nothing has been decided yet).
                if registry.connections.mode == nil, !busy {
                    Button("Back") { started = false; error = nil }.buttonStyle(FolioButtonStyle(kind: .ghost, height: 34))
                }
                if busy { Spinner(size: 13).motionTransition(Motion.item) }
                // (`FolioButtonStyle` dims a disabled button itself; the old 0.35 opacity is gone.)
                switch choice {
                case .connect:
                    Button(busy ? "Pairing…" : "Pair and connect", action: pair)
                        .buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).keyboardShortcut(.defaultAction)
                        .disabled(target == nil || busy)
                case .local:
                    Button("Run on this Mac") { registry.runLocally() }
                        .buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).keyboardShortcut(.defaultAction)
                case nil:
                    Button("Continue") {}.buttonStyle(FolioButtonStyle(kind: .ink, height: 34)).disabled(true)
                }
            }
        }
        .motion(Motion.standard, value: busy)
        .motion(Motion.standard, value: choice)
    }

    private var footerNote: String {
        if welcoming { return "Nothing is installed or changed until you say so." }
        switch choice {
        case .connect: return "The server lists this Mac as a full-access device. Revoke it there any time."
        case .local: return serverInstalled ? "The server is here. Next: the tools your agents need." : "Needs the Shephrd server installed on this Mac."
        case nil: return "Pick one to continue."
        }
    }

    /// "Get started": the flock walks out to the grass, and the question takes the welcome's place.
    private func start() {
        withAnimation(reduceMotion ? Motion.reduced : Motion.page) { started = true }
    }

    private func take() {
        guard let pending = registry.pendingPairLink else { return }
        registry.pendingPairLink = nil
        started = true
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
