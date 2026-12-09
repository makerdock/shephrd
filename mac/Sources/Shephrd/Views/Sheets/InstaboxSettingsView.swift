import AppKit
import SwiftUI

/// Settings → Instabox: sign in, give boxes GitHub and Claude access, and turn on "Run every Session in Instabox"
/// (docs/API.md "Instabox").
///
/// - Connect installs the `instabox` CLI on the server's machine when it is missing, then signs in.
/// - Sign in is Instabox's device code: the page opens in the browser, the code is shown here, polled every 3 s.
/// - GitHub: one click uses the server's `gh` sign-in (OAuth, every org the user is in, after a confirm), or a pasted PAT
///   for a narrower reach. Claude: the token `claude setup-token` prints.
/// - Tokens go to the server once and become Instabox Secrets; they are never stored here or sent back.
/// - It talks to the active server (`store.api`), so a remote box's Instabox is managed the same way.
struct InstaboxSettingsView: View {
    @State private var status: InstaboxStatus?
    @State private var patDraft = ""
    @State private var claudeDraft = ""
    /// The paste fields stay folded once a token is set (and the PAT one until asked for).
    @State private var editGithub = false
    @State private var editClaude = false
    @State private var confirmGh = false
    @State private var notice: String?
    @State private var warning: String?
    @State private var error: String?
    @State private var busy = false
    /// Connect was pressed here: open the sign-in page when its code arrives (an install may come first).
    @State private var opening = false
    @Environment(AppStore.self) private var store
    private var api: APIClient { store.api }
    /// Off-screen renders pass everything in (`--render-instabox`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: InstaboxStatus? = nil, notice: String? = nil, warning: String? = nil) {
        _status = State(initialValue: initial)
        _notice = State(initialValue: notice)
        _warning = State(initialValue: warning)
        snapshot = initial != nil
    }

    private let tick = Timer.publish(every: 3, on: .main, in: .common).autoconnect()

    var body: some View {
        // Plain stacks, and no ScrollView in a snapshot (it renders blank off screen).
        // Aqua redesign: a `SettingsPage` (it leaves the ScrollView out of a snapshot the same way).
        SettingsPage(status: statusLine) { content }
        .environment(\.renderingSnapshot, snapshot)
        // Each step of connecting (install → code → signed in), the paste fields folding, a save landing.
        .motion(value: status == nil)
        .motion(value: status?.installing)
        .motion(value: status?.login?.code)
        .motion(value: status?.account?.login)
        .motion(value: status?.github.set)
        .motion(value: status?.claude.set)
        .motion(value: status?.enabled)
        .motion(value: editGithub)
        .motion(value: editClaude)
        .motion(value: notice)
        .motion(value: warning)
        .motion(value: error)
        .motion(Motion.quick, value: busy)
        .task(id: store.serverId) {
            guard !snapshot, !store.demo else { return }
            status = nil
            await load()
        }
        .onReceive(tick) { _ in
            // Only while an install or a sign-in is under way: each read runs the CLI.
            if !snapshot, status?.login != nil || status?.installing == true, !busy { Task { await load() } }
        }
        .confirmationDialog("Give boxes your GitHub sign-in?", isPresented: $confirmGh) {
            Button("Use my GitHub sign-in") { saveGithub { try await api.useInstaboxGhLogin() } }
        } message: {
            Text("Every agent in a box can then push to any repo you can, in all your orgs. The token itself stays hidden from the box. This replaces the \(status?.github.name ?? "GH_TOKEN") Secret in your Instabox account.")
        }
        .onChange(of: blocked, initial: true) { _, on in SettingsBadges.shared.set(.instabox, on ? 1 : 0) }
    }

    /// Sessions are set to run in Instabox but nobody is signed in: new ones can't start until you do.
    private var blocked: Bool { status.map { $0.enabled && $0.account == nil && $0.login == nil && !$0.installing } ?? false }

    private var statusLine: Text {
        guard let s = status else { return SettingsStatusText.make("", "Checking Instabox…") }
        if s.installing { return SettingsStatusText.make("", "Installing the Instabox CLI…") }
        if let a = s.account {
            return SettingsStatusText.make("Signed in as \(a.login).", s.enabled ? "Every new Session runs in a box." : s.ready ? "Sessions run on this machine." : "",
                                           needs: s.ready || s.enabled ? nil : "Add GitHub and Claude to turn it on.")
        }
        if s.login != nil { return SettingsStatusText.make("", "", needs: "Waiting for you to sign in.") }
        return SettingsStatusText.make("Not connected.", "", needs: blocked ? "New Sessions can't start until you sign in." : nil)
    }

    @ViewBuilder private var content: some View {
            if let s = status {
                section("Account") { accountSection(s) }
                if s.account != nil {
                    section("GitHub") { githubSection(s) }.motionTransition(Motion.item)
                    section("Claude") { claudeSection(s) }.motionTransition(Motion.item)
                }
                if s.account != nil || s.enabled {
                    section("Sessions") { sessionsSection(s) }.motionTransition(Motion.item)
                }
                if let err = s.error { SettingsNotice(text: err) }
            } else if error == nil {
                SettingsSection(title: "Account") { SettingsSkeleton(rows: 2) }
            }
            if let error { SettingsNotice(text: error) }
    }

    // MARK: Sections

    @ViewBuilder private func accountSection(_ s: InstaboxStatus) -> some View {
        if s.installing {
            SettingsRow(title: "Installing the Instabox CLI…", subtitle: "The sign-in page opens when it's done.") {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Button("Cancel") { cancelLogin() }.buttonStyle(.settingsGhost).disabled(busy)
                }
            }
            .motionTransition(Motion.item)
        } else if let a = s.account {
            SettingsRow(dot: .ok, title: a.login, subtitle: "Signed in") {
                if let plan = a.plan { SettingsValue(text: "\(plan.capitalized) plan") }
            }
            .motionTransition(Motion.item)
        } else if let l = s.login {
            SettingsRowFrame {
                HStack(spacing: 12) {
                    SettingsDot(kind: .need)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Enter this code on Instabox's page").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                        Text(l.code).font(Theme.mono(22, .semibold)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                        caption("Waiting for you to sign in…")
                    }
                    Spacer(minLength: 12)
                    // The sign-in waits on you: the aqua button.
                    Button("Open page") { open(l) }.buttonStyle(.settingsNeed)
                    Button("Cancel") { cancelLogin() }.buttonStyle(.settingsGhost).disabled(busy)
                }
                .padding(.vertical, 4)
            }
            .motionTransition(Motion.item)
        } else {
            SettingsRow(dot: s.enabled ? .need : .off, title: "Instabox",
                        subtitle: s.cli == "missing"
                            ? "Run Sessions in cloud boxes instead of on this machine. This installs the Instabox CLI, then asks you to sign in."
                            : "Run Sessions in cloud boxes instead of on this machine.") {
                Button("Connect Instabox") {
                    opening = true
                    run { try await api.startInstaboxLogin() }
                }
                .buttonStyle(s.enabled ? SettingsButtonStyle(kind: .need) : SettingsButtonStyle(kind: .primary))
                .disabled(busy)
            }
            .motionTransition(Motion.item)
            if s.enabled {
                SettingsNote(text: "Sessions are set to run in Instabox, so new ones can't start until you sign in.", need: true)
                    .padding(.top, 14)
            }
        }
    }

    @ViewBuilder private func githubSection(_ s: InstaboxStatus) -> some View {
        SettingsRow(dot: s.github.set ? .ok : .off, title: s.github.set ? "Connected" : "Not connected",
                    subtitle: "Boxes clone, push and open PRs with it. Your GitHub sign-in (gh) is OAuth and covers every org you're in, unless an org blocks it. A fine-grained token covers one owner and only the repos you pick.") {
            HStack(spacing: 6) {
                Button("Use my GitHub sign-in") { confirmGh = true }.disabled(busy)
                Button(editGithub ? "Hide" : "Paste a token…") { editGithub.toggle() }
            }
        }
        .help("Instabox Secret \(s.github.name)")
        if editGithub {
            SettingsRowFrame {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        SecureField("GitHub token (github_pat_… or ghp_…)", text: $patDraft)
                            .onSubmit { savePat() }
                        Button("Save") { savePat() }.buttonStyle(.settingsPrimary).disabled(busy || trimmed(patDraft).isEmpty)
                    }
                    Link("Create one with Contents and Pull requests: read and write", destination: URL(string: "https://github.com/settings/personal-access-tokens/new")!)
                        .font(Theme.font(12)).tint(Theme.accent)
                }
            }
            .motionTransition(Motion.item)
        }
        if let notice { SettingsRow(dot: .ok, title: notice).motionTransition(Motion.item) }
        if let warning { SettingsNotice(text: warning).padding(.top, 14) }
    }

    @ViewBuilder private func claudeSection(_ s: InstaboxStatus) -> some View {
        SettingsRow(dot: s.claude.set ? .ok : .off, title: s.claude.set ? "Connected" : "Not connected",
                    subtitle: "Boxes run Claude Code on your plan. Run claude setup-token in a terminal and paste what it prints.") {
            if s.claude.set { Button(editClaude ? "Hide" : "Replace…") { editClaude.toggle() } }
        }
        .help("Instabox Secret \(s.claude.name)")
        if editClaude || !s.claude.set {
            SettingsRowFrame {
                HStack(spacing: 6) {
                    SecureField("Token from claude setup-token (sk-ant-oat…)", text: $claudeDraft)
                        .onSubmit { saveClaude() }
                    Button("Save") { saveClaude() }.buttonStyle(.settingsPrimary).disabled(busy || trimmed(claudeDraft).isEmpty)
                }
            }
            .motionTransition(Motion.item)
        }
    }

    @ViewBuilder private func sessionsSection(_ s: InstaboxStatus) -> some View {
        SettingsRow(title: "Run every Session in Instabox",
                    subtitle: s.ready || s.enabled
                        ? "New Sessions and Projects the orchestrator starts run Claude Code in their own box and deliver a PR. Work that needs this machine (Xcode, simulators) and repos without a GitHub origin stay local. A box is deleted 24 hours after it starts."
                        : "Add GitHub and Claude above to turn this on.") {
            Toggle("Run every Session in Instabox", isOn: Binding(
                get: { s.enabled },
                set: { on in set(InstaboxSettingsRequest(enabled: on)) }
            ))
            .toggleStyle(.settingsSwitch)
            .labelsHidden()
            // It can always be turned off.
            .disabled(busy || (!s.ready && !s.enabled))
        }
        SettingsRow(title: "Boxes at once", subtitle: s.boxes.map { "\($0) running or paused now." }) {
            SettingsStepper("Boxes at once", value: Binding(get: { s.maxBoxes }, set: { set(InstaboxSettingsRequest(maxBoxes: $0)) }), in: 1 ... 50)
                .disabled(busy)
        }
        SettingsRow(title: "Daily spend limit", subtitle: "\(s.dailyUsd.formatted(.currency(code: "USD"))) a day") {
            SettingsStepper("Daily spend limit in US dollars", value: Binding(get: { Int(s.dailyUsd.rounded()) }, set: { set(InstaboxSettingsRequest(dailyUsd: Double($0))) }), in: 1 ... 500)
                .disabled(busy)
        }
        caption("Past either limit no new box starts; running ones carry on.").padding(.horizontal, 2).padding(.top, 10)
    }

    private func secretLabel(_ secret: InstaboxStatus.Secret, missing: String) -> some View {
        SettingsStatus(text: secret.set ? "Connected" : missing, ok: secret.set ? true : nil)
            .help("Instabox Secret \(secret.name)")
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: @escaping () -> C) -> some View {
        SettingsSection(title: title, content: content)
    }

    // MARK: Actions

    private func trimmed(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func open(_ l: InstaboxStatus.Login) {
        if let url = URL(string: l.url), url.scheme == "https" { NSWorkspace.shared.open(url) }
    }

    private func savePat() {
        let token = trimmed(patDraft)
        guard !token.isEmpty else { return }
        saveGithub { try await api.setInstaboxGithub(token) }
    }

    private func saveGithub(_ action: @escaping () async throws -> InstaboxTokenResponse) {
        run {
            let r = try await action()
            patDraft = ""
            editGithub = false
            notice = r.owners.isEmpty ? "GitHub connected" : "Signed in as \(r.owners[0])" + (r.owners.count > 1 ? ", with orgs \(r.owners.dropFirst().joined(separator: ", "))" : "")
            warning = r.unreachable.isEmpty ? nil : "Can't see \(r.unreachable.joined(separator: ", ")). Sessions there will fail to clone."
            return r.status
        }
    }

    private func saveClaude() {
        let token = trimmed(claudeDraft)
        guard !token.isEmpty else { return }
        run {
            let r = try await api.setInstaboxClaude(token)
            claudeDraft = ""
            editClaude = false
            return r.status
        }
    }

    private func set(_ req: InstaboxSettingsRequest) { run { try await api.setInstaboxSettings(req) } }

    private func cancelLogin() {
        opening = false
        run { try await api.cancelInstaboxLogin() }
    }

    /// Show a new status; the first one carrying a code opens the sign-in page, if Connect was pressed here.
    private func apply(_ s: InstaboxStatus) {
        status = s
        if opening, let l = s.login {
            opening = false
            open(l)
        } else if s.account != nil || (s.error != nil && !s.installing) {
            opening = false
        }
    }

    private func load() async {
        do {
            apply(try await api.instaboxStatus())
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = "Couldn't reach the Shephrd server: \(error.localizedDescription)"
        }
    }

    private func run(_ action: @escaping () async throws -> InstaboxStatus) {
        busy = true
        Task {
            do {
                apply(try await action())
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }
}

/// `--render-instabox <dir> [--live]`: Settings → Instabox off screen in each state, from fixtures (or with `--live` the
/// server's own `GET /api/instabox`), then exits. Drawn in a never-shown window, like `ComposioSnapshot`.
@MainActor
enum InstaboxSnapshot {
    private static func fixture(_ edit: (inout InstaboxStatus) -> Void = { _ in }) -> InstaboxStatus {
        var s = InstaboxStatus(cli: "ok", installing: false, account: .init(login: "you@example.com", plan: "pro"), login: nil,
                               github: .init(set: true, name: "GH_TOKEN"), claude: .init(set: true, name: "CLAUDE_CODE_OAUTH_TOKEN"),
                               ready: true, enabled: true, maxBoxes: 4, dailyUsd: 5, boxes: 2, error: nil)
        edit(&s)
        return s
    }

    private static func signedOut(_ s: inout InstaboxStatus) {
        s.account = nil
        s.github.set = false
        s.claude.set = false
        s.ready = false
        s.enabled = false
        s.boxes = nil
    }

    static func renderAndExit(to dir: String, live: Bool) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        if live {
            guard let data = try? Data(contentsOf: APIClient.defaultBaseURL.appendingPathComponent("instabox")),
                  let s = try? JSONDecoder().decode(InstaboxStatus.self, from: data) else {
                print("couldn't read GET /api/instabox")
                exit(1)
            }
            draw(InstaboxSettingsView(initial: s), to: url, "instabox-live")
            exit(0)
        }
        draw(InstaboxSettingsView(initial: fixture { signedOut(&$0); $0.cli = "missing" }), to: url, "1-no-cli")
        draw(InstaboxSettingsView(initial: fixture { signedOut(&$0); $0.cli = "missing"; $0.installing = true }), to: url, "1b-installing")
        draw(InstaboxSettingsView(initial: fixture { signedOut(&$0); $0.enabled = true }), to: url, "2b-signed-out-but-on")
        draw(InstaboxSettingsView(initial: fixture { signedOut(&$0) }), to: url, "2-signed-out")
        draw(InstaboxSettingsView(initial: fixture { signedOut(&$0); $0.login = .init(url: "https://auth.instabox.sh/device", code: "ABCD-1234") }), to: url, "3-signing-in")
        draw(InstaboxSettingsView(initial: fixture { $0.github.set = false; $0.claude.set = false; $0.ready = false; $0.enabled = false; $0.boxes = 0 }), to: url, "4-needs-tokens")
        draw(InstaboxSettingsView(initial: fixture(), notice: "Signed in as you, with orgs acme, beta", warning: "Can't see gamma/app. Sessions there will fail to clone."), to: url, "5-on")
        exit(0)
    }

    private static func draw(_ view: InstaboxSettingsView, to dir: URL, _ name: String) {
        let host = NSHostingView(rootView: view.environment(AppStore(demo: true))
            .background(Theme.sheet).environment(\.colorScheme, SnapshotLook.scheme))
        host.appearance = SnapshotLook.appearance
        let size = host.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = SnapshotLook.appearance
        window.contentView = host
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        let file = dir.appendingPathComponent("\(name).png")
        try? png.write(to: file)
        print(file.path)
    }
}
