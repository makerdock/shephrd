import AppKit
import SwiftUI

/// The onboarding screen of a server that lacks GitHub or a harness, in place of the whole app (`SetupGate`). Left: the
/// mark as progress (`FoldView`), each ready tool walking in under the crook. Right: what is required, a button that
/// installs it on the server and signs it in, and the optional tools. The server switcher stays
/// in reach, so a box that can't be set up never traps the window.
///
/// Aqua redesign (`design/redesign/mock/app-settings-setup.html`): the headline is large and tight on the tinted
/// ground; the groups are section heads over hairline rows (a dot plus words, "Ready" as a quiet word); the row's
/// button is a capsule, ink when it is the next thing to do. A sign-in opening under a row, a tool turning ready and
/// the screen handing over to the app all move through `Motion`.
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

    private var ready: Bool { store.setup?.ready == true }
    private var arriving: Bool { entering || entered }

    var body: some View {
        // (Was its own two-pane `HStack`; the layout is `OnboardingStage` now, shared with the screens before it.)
        OnboardingStage {
            picture
        } content: {
            OnboardingRailRow(current: arriving ? .repo : .tools)
            if case .offline(let reason) = store.connection { OfflineBanner(reason: reason) }
            if rendering { groups.frame(maxHeight: .infinity, alignment: .top) } else { ScrollView { groups } }
            footer
        }
    }

    /// The mark with its flock, and what this is. The words follow the work: what is needed, then that everyone is
    /// in, then the welcome as the last dot walks under the crook.
    private var picture: some View {
        let name = OnboardingPicture<SetupChrome>.unbroken(store.serverName)
        let place = store.isRemote ? "server" : "Mac"
        return OnboardingPicture(
            dots: dots, hovered: hovered.flatMap { ["github": 0, "harness": 1][$0] },
            title: arriving ? "Welcome to the fold." : ready ? "Everyone's in." : "Bring \(name) into the fold",
            detail: arriving ? "Opening Shephrd. Next, bring in your first repo."
                : ready ? "\(name) has GitHub and a coding agent. Open Shephrd and bring in your first repo."
                : "Agents need GitHub and one coding agent on this \(place). Shephrd installs them there. You only sign in."
        ) {
            SetupChrome()
        }
    }

    private var groups: some View {
        SetupGroups(instabox: instabox, hovered: $hovered, guided: true)
            .frame(maxWidth: 560, alignment: .leading)
            .padding(.horizontal, 40)
            // (Was 52: the rail's row stands over the groups now.)
            .padding(.top, 28)
            .padding(.bottom, 32)
            .frame(maxWidth: .infinity)
    }

    private var footer: some View {
        OnboardingFooter(note: store.setup?.missing ?? "Ready. Add the optional tools now or later.") {
            // (`FolioButtonStyle` dims a disabled button itself; the old 0.35 opacity is gone.)
            // The button names where it goes once it can go there.
            Button(ready ? "Open Shephrd" : "Continue", action: enter)
                .buttonStyle(FolioButtonStyle(kind: .ink, height: 34))
                .keyboardShortcut(.defaultAction)
                .disabled(!ready || entering)
                .motion(Motion.standard, value: ready)
        }
    }

    private func enter() {
        guard !entering, store.setup?.ready == true else { return }
        guard !reduceMotion else { return store.finishSetup() }
        entering = true
        Task {
            // The walk, and a beat on the finished mark.
            try? await Task.sleep(for: .milliseconds(1500))
            withAnimation(Motion.page) { store.finishSetup() }
            entering = false
        }
    }
}

/// The first answer isn't in yet, for a server that wasn't known to be ready.
/// The same stage as the setup screen it turns into (the flock out on the grass, the rail, the groups' skeleton where
/// the groups will be), so the answer arriving changes the words and fills the rows instead of swapping the screen.
struct SetupCheckingView: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        let name = OnboardingPicture<SetupChrome>.unbroken(store.serverName)
        OnboardingStage {
            OnboardingPicture(
                dots: FlockLayout.dots(all: .out), hovered: nil,
                title: store.connection == .online ? "Counting heads on \(name)" : "Calling \(name)",
                // (The right pane says what is happening; this says why.)
                detail: "Seeing which tools are already there, so you only set up what is missing."
            ) {
                SetupChrome()
            }
        } content: {
            OnboardingRailRow(current: .tools)
            VStack(alignment: .leading, spacing: 34) {
                HStack(spacing: 10) {
                    Spinner(size: 14)
                    Text(store.connection == .online ? "Checking what's installed on \(store.serverName)…" : "Connecting to \(store.serverName)…")
                        .font(Theme.font(13)).foregroundStyle(Theme.text)
                        .motion(Motion.standard, value: store.connection == .online)
                }
                ForEach(0..<2, id: \.self) { _ in FolioSkeleton(lines: 3) }
            }
            .frame(maxWidth: 560, alignment: .leading)
            .padding(.horizontal, 40)
            .padding(.top, 28)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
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
    /// The onboarding screen (not Settings): the next thing to do is tagged, a finished group says so, and the optional
    /// tools wait folded behind one row so the two required ones are all there is to read.
    private var guided: Bool
    /// Guided: the optional tools are unfolded.
    @State private var showOptional = false

    init(instabox: InstaboxStatus? = nil, hovered: Binding<String?> = .constant(nil), guided: Bool = false) {
        self.guided = guided
        _hovered = hovered
        _instabox = State(initialValue: instabox)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 34) {
            if let s = store.setup {
                group("GitHub", note: done(s, "github") ? "Done" : "Required") { rows(s.listed("github"), next: s.next) }
                    .motionTransition(Motion.pageSwap)
                group("Coding agent", note: done(s, "harness") ? "Done" : "At least one") { rows(s.listed("harness"), next: s.next) }
                    .motionTransition(Motion.pageSwap)
                if guided && !showOptional {
                    optionalFold(s).motionTransition(Motion.pageSwap)
                } else {
                    group("Optional", note: "You can add these later in Settings") {
                        instaboxRow
                        // (Each row draws its own hairline now; the separator that stood here is not needed.)
                        rows(s.listed("extra"), next: nil)
                    }
                    .motionTransition(Motion.pageSwap)
                }
            } else if store.missingRoutes.contains(.setup) {
                if let mismatch = store.mismatch {
                    VersionMismatchCard(mismatch: mismatch)
                } else {
                    Text("This server's build has no Setup.").font(Theme.font(14)).foregroundStyle(Theme.text)
                }
            } else if problem == nil {
                // Not read yet: the groups' skeleton, then the groups fade up in its place.
                VStack(alignment: .leading, spacing: 34) {
                    ForEach(0..<2, id: \.self) { _ in FolioSkeleton(lines: 3) }
                }
                .accessibilityElement().accessibilityLabel("Checking what's installed…")
                .motionTransition(Motion.item)
            }
            if let problem {
                Text(problem).font(Theme.font(12)).foregroundStyle(Theme.destructive)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    .motionTransition(Motion.item)
            }
        }
        // Loading → the groups; a problem appearing; a tool starting, asking for a sign-in, turning ready.
        .motion(Motion.page, value: store.setup == nil)
        .motion(Motion.standard, value: problem)
        .motion(Motion.standard, value: showOptional)
        .motion(Motion.standard, value: store.setup?.tools.map { "\($0.id):\($0.ready):\($0.phase != nil):\($0.login != nil):\($0.error ?? "")" })
        .motion(Motion.standard, value: [instabox?.ready == true, instabox?.installing == true, instabox?.login != nil, instabox?.account != nil])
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
                    Button("Done") { showInstabox = false }.keyboardShortcut(.defaultAction).buttonStyle(FolioButtonStyle(kind: .ink))
                }
                .padding([.horizontal, .bottom], 20)
            }
            .frame(height: 560)
        }
    }

    private func group<C: View>(_ title: String, note: String, @ViewBuilder _ content: () -> C) -> some View {
        // (Was a small title over a filled card; now the section head over hairline rows, the note beside the name.)
        VStack(alignment: .leading, spacing: 0) {
            FolioSectionHead(title: title, note: note.prefix(1).lowercased() + note.dropFirst())
            VStack(spacing: 0) { content() }
        }
    }

    /// Guided only: a group that has what it needs says "done" in place of "required".
    private func done(_ s: SetupStatus, _ kind: String) -> Bool {
        guided && s.tools.contains { $0.kind == kind && $0.ready }
    }

    /// Guided: the optional tools as one quiet row, named, that unfolds into the group.
    private func optionalFold(_ s: SetupStatus) -> some View {
        let names = (["Instabox"] + s.listed("extra").map(\.name)).joined(separator: ", ")
        return Button { showOptional = true } label: {
            HStack(spacing: 10) {
                Image(systemName: "plus").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text).frame(width: 14)
                Text("Optional extras").font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
                Text("\(names). Now, or later in Settings.").font(Theme.font(12)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                Text("Show").font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
            }
            .padding(.horizontal, 2).frame(minHeight: 48)
            .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(SetupFoldStyle())
        .accessibilityLabel("Show optional extras: \(names)")
    }

    @ViewBuilder private func rows(_ tools: [SetupTool], next: String?) -> some View {
        ForEach(Array(tools.enumerated()), id: \.element.id) { _, t in
            SetupRow(
                name: t.name, detail: t.detail, ready: t.ready, running: t.phase != nil, login: t.login, error: t.error,
                action: t.actionTitle, primary: t.id == next, disabled: busy.contains(t.id),
                tag: guided && t.id == next && t.phase == nil ? "Next" : nil,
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
/// Aqua redesign: a hairline row. The state is a dot (ink when ready, dim when not) or the spinner; a ready tool with
/// nothing to press says "Ready" at the end. Its button is a capsule: ink when it is the next step, outlined otherwise.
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
    /// The onboarding screen's word on the one row to do next ("Next"), in the aqua that marks what waits on you.
    var tag: String? = nil
    var start: () -> Void
    var cancel: () -> Void
    var submit: (String) -> Void
    @State private var pasted = ""
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                state.frame(width: 14)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 8) {
                        Text(name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
                        if let tag { FolioTag(tag, kind: .need).motionTransition(Motion.item) }
                    }
                    Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 12)
                if running {
                    Button("Cancel", action: cancel).buttonStyle(FolioButtonStyle(kind: .ghost)).disabled(disabled)
                        .motionTransition(Motion.item)
                } else if let action {
                    if primary {
                        Button(action, action: start).buttonStyle(FolioButtonStyle(kind: .ink)).disabled(disabled)
                            .accessibilityLabel("\(action) \(name)")
                            .motionTransition(Motion.item)
                    } else {
                        Button(action, action: start).buttonStyle(FolioButtonStyle()).disabled(disabled)
                            .accessibilityLabel("\(action) \(name)")
                            .motionTransition(Motion.item)
                    }
                } else if ready {
                    Text("Ready").font(Theme.font(12)).foregroundStyle(Theme.text).accessibilityHidden(true)
                        .motionTransition(Motion.item)
                }
            }
            .accessibilityElement(children: .contain)
            if let login { signIn(login).padding(.leading, 28).motionTransition(Motion.item) }
            if let error, !running {
                Text(error).font(Theme.font(12)).foregroundStyle(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    .padding(.leading, 28)
                    .motionTransition(Motion.item)
            }
        }
        .padding(.horizontal, 2)
        .padding(.vertical, 12)
        .frame(minHeight: 56)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    @ViewBuilder private var state: some View {
        if running {
            Spinner(size: 14)
        } else if ready {
            // (Was a green check; the ready state is the ink dot now.)
            FolioDot(kind: .ok).accessibilityHidden(false)
                .accessibilityLabel("Ready")
                .motionTransition(Motion.item)
        } else {
            FolioDot(kind: .idle).accessibilityHidden(false)
                .accessibilityLabel("Not set up")
                .motionTransition(Motion.item)
        }
    }

    @ViewBuilder private func signIn(_ l: SetupLogin) -> some View {
        if l.paste {
            VStack(alignment: .leading, spacing: 8) {
                Text("Sign in on the page that opened, then paste the code it shows.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text)
                HStack(spacing: 8) {
                    SecureField("Code", text: $pasted)
                        .font(Theme.mono(12))
                        .folioField()
                        .onSubmit(send)
                    Button("Submit", action: send).buttonStyle(FolioButtonStyle(kind: .ink))
                        .disabled(disabled || code.isEmpty)
                    Button("Open page") { SetupGroups.open(l.url) }.buttonStyle(FolioButtonStyle())
                }
            }
        } else if let c = l.code {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Enter this code on the page that opened").font(Theme.font(12)).foregroundStyle(Theme.text)
                    Text(c).font(Theme.mono(22, .semibold)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                }
                Spacer()
                Button(copied ? "Copied" : "Copy code") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(c, forType: .string)
                    copied = true
                }
                .buttonStyle(FolioButtonStyle())
                .motion(Motion.quick, value: copied)
                Button("Open page") { SetupGroups.open(l.url) }.buttonStyle(FolioButtonStyle())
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

/// The folded optional row's hover and press: its words lean toward the pointer, like the welcome's steps.
private struct SetupFoldStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .offset(x: hovering ? 4 : 0)
                .opacity(configuration.isPressed ? 0.7 : 1)
                .motion(Motion.quick, value: hovering)
                .motion(Motion.quick, value: configuration.isPressed)
        }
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
