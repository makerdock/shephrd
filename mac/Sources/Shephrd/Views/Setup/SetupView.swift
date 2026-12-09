import AppKit
import SwiftUI

/// The onboarding screen of a server that lacks GitHub or a harness, in place of the whole app (`SetupGate`). Left: the
/// mark as progress (`FoldView`), each ready tool walking in under the crook. Right: what is required, a button that
/// installs it on the server and signs it in, and the optional tools. The server switcher stays
/// in reach, so a box that can't be set up never traps the window.
struct SetupView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Off-screen renders pass Instabox's state in, since nothing is loaded there.
    var instabox: InstaboxStatus?
    /// Off-screen renders: the moment Continue was pressed.
    var entered = false
    /// The row under the pointer, by kind: its dot answers.
    @State private var hovered: String?
    /// Continue was pressed: the last dot walks in, then the app opens.
    @State private var entering = false

    private var dots: [FoldDot] { FlockLayout.dots(for: store.setup, entering: entering || entered) }

    var body: some View {
        HStack(spacing: 0) {
            picture
                .frame(width: 460)
                .frame(maxHeight: .infinity)
                .background(Theme.canvas)
            Rectangle().fill(Theme.line).frame(width: 1)
            VStack(spacing: 0) {
                if case .offline(let reason) = store.connection { OfflineBanner(reason: reason) }
                if rendering { groups.frame(maxHeight: .infinity, alignment: .top) } else { ScrollView { groups } }
                footer
            }
            .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.surface)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas)
    }

    /// The mark with its flock, and what this is.
    private var picture: some View {
        VStack(alignment: .leading, spacing: 0) {
            SetupChrome()
            Spacer(minLength: 20)
            FoldView(dots: dots, hovered: hovered.flatMap { ["github": 0, "harness": 1][$0] })
                // The mark's artboard has 8 units of air on the left: the crook stands on the headline's edge.
                .padding(.leading, -12)
            Spacer(minLength: 20)
            VStack(alignment: .leading, spacing: 12) {
                Text("Bring \(store.serverName) into the fold")
                    .font(Theme.font(34, .semibold)).tracking(-0.8)
                    .foregroundStyle(Theme.textStrong)
                    .lineLimit(3).minimumScaleFactor(0.7)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Text("Agents need GitHub and one coding agent on this \(store.isRemote ? "server" : "Mac"). Shephrd installs them there. You only sign in.")
                    .font(Theme.font(14)).foregroundStyle(Theme.text).lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.bottom, 44)
        }
        .padding(.horizontal, 40)
    }

    private var groups: some View {
        SetupGroups(instabox: instabox, hovered: $hovered)
            .frame(maxWidth: 560, alignment: .leading)
            .padding(.horizontal, 40)
            .padding(.top, 52)
            .padding(.bottom, 32)
            .frame(maxWidth: .infinity)
    }

    private var footer: some View {
        HStack(spacing: 12) {
            Text(store.setup?.missing ?? "Ready. Add the optional tools now or later.")
                .font(Theme.font(12.5)).foregroundStyle(Theme.text)
            Spacer()
            let ready = store.setup?.ready == true
            Button("Continue", action: enter)
                .buttonStyle(PrimaryButtonStyle())
                .keyboardShortcut(.defaultAction)
                .disabled(!ready || entering)
                .opacity(ready ? 1 : 0.35)
        }
        .frame(maxWidth: 560)
        .padding(.horizontal, 40)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    private func enter() {
        guard !entering, store.setup?.ready == true else { return }
        guard !reduceMotion else { return store.finishSetup() }
        entering = true
        Task {
            // The walk, and a beat on the finished mark.
            try? await Task.sleep(for: .milliseconds(1500))
            withAnimation(.easeOut(duration: 0.35)) { store.finishSetup() }
            entering = false
        }
    }
}

/// The first answer isn't in yet, for a server that wasn't known to be ready.
struct SetupCheckingView: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        VStack(spacing: 0) {
            SetupChrome().padding(.horizontal, 40)
            VStack(spacing: 10) {
                Spinner(size: 18)
                Text(store.connection == .online ? "Checking what's installed on \(store.serverName)…" : "Connecting to \(store.serverName)…")
                    .font(Theme.font(14)).foregroundStyle(Theme.text)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.surface)
    }
}

/// Room for the traffic lights, and the server switcher.
struct SetupChrome: View {
    var body: some View {
        HStack(spacing: 0) {
            // Its container is inset 40 pt: the rest of the traffic lights' width.
            WindowDragArea().frame(width: Theme.trafficLightsWidth - 30)
            ServerSwitcher().fixedSize()
            WindowDragArea()
        }
        .frame(height: 52)
    }
}

/// The three groups, used by the onboarding screen and Settings → Setup. Polls while it is on screen: fast while something
/// runs, slowly otherwise (a sign-in done in a terminal shows up too).
struct SetupGroups: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    @State private var instabox: InstaboxStatus?
    @State private var problem: String?
    @State private var busy: Set<String> = []
    /// Started here: open its sign-in page once, when it arrives (an install may come first).
    @State private var opening: Set<String> = []
    @State private var showInstabox = false

    /// The kind of the row under the pointer, for the setup screen's picture.
    @Binding private var hovered: String?

    init(instabox: InstaboxStatus? = nil, hovered: Binding<String?> = .constant(nil)) {
        _hovered = hovered
        _instabox = State(initialValue: instabox)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            if let s = store.setup {
                group("GitHub", note: "Required") { rows(s.listed("github"), next: s.next) }
                group("Coding agent", note: "At least one") { rows(s.listed("harness"), next: s.next) }
                group("Optional", note: "You can add these later in Settings") {
                    instaboxRow
                    Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    rows(s.listed("extra"), next: nil)
                }
            } else if store.missingRoutes.contains(.setup) {
                if let mismatch = store.mismatch {
                    VersionMismatchCard(mismatch: mismatch)
                } else {
                    Text("This server's build has no Setup.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
            } else if problem == nil {
                Spinner(size: 16)
            }
            if let problem {
                Text(problem).font(Theme.font(12)).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
        }
        .task(id: store.serverId) {
            guard !rendering, !store.demo else { return }
            instabox = nil
            var n = 0
            while !Task.isCancelled {
                await poll(instabox: n % 5 == 0 || instabox?.login != nil || instabox?.installing == true)
                n += 1
                let running = store.setup?.isBusy == true || instabox?.login != nil || instabox?.installing == true
                do { try await Task.sleep(for: .seconds(running ? 2 : 8)) } catch { return }
            }
        }
        .sheet(isPresented: $showInstabox, onDismiss: { Task { await poll(instabox: true) } }) {
            VStack(spacing: 0) {
                InstaboxSettingsView()
                HStack {
                    Spacer()
                    Button("Done") { showInstabox = false }.keyboardShortcut(.defaultAction)
                }
                .padding([.horizontal, .bottom], 20)
            }
            .frame(height: 560)
        }
    }

    private func group<C: View>(_ title: String, note: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Text(note).font(Theme.font(12)).foregroundStyle(Theme.text)
            }
            VStack(spacing: 0) { content() }
                .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.chrome))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
        }
    }

    @ViewBuilder private func rows(_ tools: [SetupTool], next: String?) -> some View {
        ForEach(Array(tools.enumerated()), id: \.element.id) { i, t in
            if i > 0 { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
            SetupRow(
                name: t.name, detail: t.detail, ready: t.ready, running: t.phase != nil, login: t.login, error: t.error,
                action: t.actionTitle, primary: t.id == next, disabled: busy.contains(t.id),
                start: { opening.insert(t.id); send(t.id) { try await $0.startSetup(t.id) } },
                cancel: { opening.remove(t.id); send(t.id) { try await $0.cancelSetup(t.id) } },
                submit: { code in send(t.id) { try await $0.setupCode(t.id, code: code) } }
            )
            .onHover { hovered = $0 ? t.kind : nil }
        }
    }

    // MARK: Instabox (its own routes and settings page)

    private var instaboxRow: some View {
        let s = instabox
        let signedIn = s?.account != nil
        let running = s?.installing == true || s?.login != nil
        let detail: String = {
            guard let s else { return "Cloud boxes, so Sessions don't run on this \(store.isRemote ? "server" : "Mac")." }
            if s.installing { return "Installing on the server…" }
            if s.login != nil { return "Waiting for you to sign in…" }
            if let a = s.account { return s.ready ? a.login : "Signed in. Boxes still need GitHub and Claude access." }
            return "Cloud boxes, so Sessions don't run on this \(store.isRemote ? "server" : "Mac")."
        }()
        return SetupRow(
            name: "Instabox", detail: detail, ready: s?.ready == true, running: running,
            login: s?.login.map { SetupLogin(url: $0.url, code: $0.code, paste: false) }, error: s?.error,
            action: s == nil || running || s?.ready == true ? nil : signedIn ? "Finish…" : s?.cli == "missing" ? "Install" : "Sign in",
            primary: false, disabled: busy.contains("instabox"),
            start: {
                if signedIn { showInstabox = true } else { opening.insert("instabox"); sendInstabox { try await $0.startInstaboxLogin() } }
            },
            cancel: { opening.remove("instabox"); sendInstabox { try await $0.cancelInstaboxLogin() } },
            submit: { _ in }
        )
    }

    // MARK: Actions

    private func poll(instabox withInstabox: Bool) async {
        let api = store.api, server = store.serverId
        do {
            let s = try await api.setupStatus()
            guard store.serverId == server else { return }
            apply(s)
            problem = nil
        } catch where VersionMismatch.isMissingRoute(error) {
            guard store.serverId == server else { return }
            store.note(route: .setup, error)
            problem = nil
        } catch is CancellationError {
        } catch {
            if (error as? URLError)?.code != .cancelled, store.setup == nil { problem = error.localizedDescription }
        }
        if withInstabox, let i = try? await api.instaboxStatus(), store.serverId == server { apply(i) }
    }

    private func apply(_ s: SetupStatus) {
        store.apply(setup: s)
        for t in s.tools where opening.contains(t.id) {
            if let l = t.login {
                opening.remove(t.id)
                Self.open(l.url)
            } else if t.phase == nil {
                opening.remove(t.id)
            }
        }
    }

    private func apply(_ s: InstaboxStatus) {
        instabox = s
        guard opening.contains("instabox") else { return }
        if let l = s.login {
            opening.remove("instabox")
            Self.open(l.url)
        } else if !s.installing {
            opening.remove("instabox")
        }
    }

    private func send(_ id: String, _ action: @escaping (APIClient) async throws -> SetupStatus) {
        run(id) { api, server in
            let s = try await action(api)
            if store.serverId == server { apply(s) }
        }
    }

    private func sendInstabox(_ action: @escaping (APIClient) async throws -> InstaboxStatus) {
        run("instabox") { api, server in
            let s = try await action(api)
            if store.serverId == server { apply(s) }
        }
    }

    private func run(_ id: String, _ work: @escaping (APIClient, String) async throws -> Void) {
        busy.insert(id)
        let api = store.api, server = store.serverId
        Task {
            do {
                try await work(api, server)
                problem = nil
                // A running job is followed closely from here on, whatever the slow poll is waiting for.
                while !Task.isCancelled, store.serverId == server, store.setup?.isBusy == true, id != "instabox" {
                    busy.remove(id)
                    try await Task.sleep(for: .seconds(2))
                    await poll(instabox: false)
                }
                while !Task.isCancelled, store.serverId == server, id == "instabox", instabox?.installing == true || instabox?.login != nil {
                    busy.remove(id)
                    try await Task.sleep(for: .seconds(3))
                    await poll(instabox: true)
                }
            } catch {
                problem = error.localizedDescription
            }
            busy.remove(id)
        }
    }

    /// Straight to the browser: the window's `openURL` routes links into the app.
    static func open(_ link: String) {
        if let url = URL(string: link), url.scheme == "https" { NSWorkspace.shared.open(url) }
    }
}

/// One tool: its state, what it is for or who it is signed in as, and its button. A sign-in opens up beneath it.
struct SetupRow: View {
    var name: String
    var detail: String
    var ready: Bool
    var running: Bool
    var login: SetupLogin?
    var error: String?
    var action: String?
    var primary: Bool
    var disabled: Bool
    var start: () -> Void
    var cancel: () -> Void
    var submit: (String) -> Void
    @State private var pasted = ""
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                state.frame(width: 18)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong)
                    Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 12)
                if running {
                    Button("Cancel", action: cancel).buttonStyle(QuietButtonStyle(foreground: Theme.text)).disabled(disabled)
                } else if let action {
                    if primary {
                        Button(action, action: start).buttonStyle(PrimaryButtonStyle()).disabled(disabled)
                            .accessibilityLabel("\(action) \(name)")
                    } else {
                        Button(action, action: start).buttonStyle(QuietButtonStyle()).disabled(disabled)
                            .accessibilityLabel("\(action) \(name)")
                    }
                }
            }
            .accessibilityElement(children: .contain)
            if let login { signIn(login).padding(.leading, 30) }
            if let error, !running {
                Text(error).font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    .padding(.leading, 30)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    @ViewBuilder private var state: some View {
        if running {
            Spinner(size: 14)
        } else if ready {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 15)).foregroundStyle(Theme.ok)
                .accessibilityLabel("Ready")
        } else {
            Image(systemName: "circle.dashed").font(.system(size: 15)).foregroundStyle(Theme.icon)
                .accessibilityLabel("Not set up")
        }
    }

    @ViewBuilder private func signIn(_ l: SetupLogin) -> some View {
        if l.paste {
            VStack(alignment: .leading, spacing: 8) {
                Text("Sign in on the page that opened, then paste the code it shows.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text)
                HStack(spacing: 8) {
                    SecureField("Code", text: $pasted)
                        .textFieldStyle(.plain)
                        .font(Theme.mono(12)).foregroundStyle(Theme.textStrong)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink1))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
                        .onSubmit(send)
                    Button("Submit", action: send).buttonStyle(PrimaryButtonStyle())
                        .disabled(disabled || code.isEmpty)
                        .opacity(code.isEmpty ? 0.35 : 1)
                    Button("Open page") { SetupGroups.open(l.url) }.buttonStyle(QuietButtonStyle())
                }
            }
        } else if let c = l.code {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Enter this code on the page that opened").font(Theme.font(12)).foregroundStyle(Theme.text)
                    Text(c).font(Theme.mono(20, .semibold)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                }
                Spacer()
                Button(copied ? "Copied" : "Copy code") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(c, forType: .string)
                    copied = true
                }
                .buttonStyle(QuietButtonStyle())
                Button("Open page") { SetupGroups.open(l.url) }.buttonStyle(QuietButtonStyle())
            }
            .onChange(of: c) { copied = false }
        }
    }

    private var code: String { pasted.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func send() {
        guard !code.isEmpty else { return }
        submit(code)
        pasted = ""
    }
}

/// Settings → Setup: the same groups, for a server that is already in use.
struct SetupSettingsView: View {
    var body: some View {
        ScrollView { SetupGroups().padding(20) }
            .frame(width: SettingsMetrics.paneWidth)
            .frame(minHeight: 420)
    }
}
