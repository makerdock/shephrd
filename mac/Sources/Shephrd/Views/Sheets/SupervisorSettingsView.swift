import AppKit
import SwiftUI

/// Settings → Supervisor: the kill switch (on / read-only / off), the four caps on what the Supervisor may send, and whether
/// a turn the phone starts may use its write tools (`GET`/`PUT /api/supervisor/settings`, docs/API.md "Supervisor"). The
/// server enforces all of it; this is only where the user sets it. The phone has no route to change any of this.
struct SupervisorSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var settings = SupervisorSettings.defaults
    @State private var error: String?
    @State private var busy = false
    /// Off-screen renders pass the settings in (`--render-supervisor-settings`), since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: SupervisorSettings? = nil) {
        snapshot = initial != nil
        _settings = State(initialValue: initial ?? .defaults)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("The Supervisor chats in Overview, opens Workspaces and instructs Workspace agents. These limits are enforced by the server, whoever is asking.")
                .font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)

            section("Switch") {
                Picker("Supervisor", selection: modeBinding) {
                    Text("On").tag(SupervisorMode.on)
                    Text("Read-only").tag(SupervisorMode.readOnly)
                    Text("Off").tag(SupervisorMode.off)
                }
                .pickerStyle(.segmented).labelsHidden().frame(width: 280)
                .disabled(busy)
                Text(modeNote).font(Theme.font(12)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            }

            section("Limits") {
                capRow("Instructions per turn", value: capBinding(\.perTurn), range: 0...50)
                capRow("Instructions to one Workspace per hour", value: capBinding(\.perWorkspacePerHour), range: 0...100)
                capRow("Unanswered at a time, per Workspace", value: capBinding(\.unansweredPerWorkspace), range: 0...20)
                capRow("Turns per day", value: capBinding(\.turnsPerDay), range: 0...1000)
                Text("At a limit the Supervisor's tool refuses and says why; it tells you in the chat.")
                    .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            }

            section("Phone") {
                Toggle("Phone can't use the Supervisor's write tools", isOn: phoneBlockedBinding)
                    .toggleStyle(.switch).disabled(busy)
                Text("A Supervisor turn that starts from a message on the phone then only reads and answers: it can't open Workspaces or instruct agents.")
                    .font(Theme.font(12)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true)
            }

            if let error { Text(error).font(Theme.font(12)).foregroundStyle(Theme.warning) }
        }
        .padding(20)
        .frame(width: 600, alignment: .leading)
        .frame(minHeight: 420, alignment: .top)
        .task(id: store.serverId) {
            guard !snapshot else { return }
            do { settings = try await store.api.supervisorSettings(); error = nil } catch { self.error = error.localizedDescription }
        }
    }

    private var modeNote: String {
        switch settings.mode {
        case .on: return "It acts through its tools."
        case .readOnly: return "It reads and answers, and every write tool is refused."
        case .off: return "It is not running, and messages to it are refused."
        case .unknown: return ""
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            content()
        }
    }

    private func capRow(_ title: String, value: Binding<Int>, range: ClosedRange<Int>) -> some View {
        Stepper(value: value, in: range) {
            HStack {
                Text(title).font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                Spacer()
                Text("\(value.wrappedValue)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text).monospacedDigit()
            }
        }
        .disabled(busy)
    }

    private var modeBinding: Binding<SupervisorMode> {
        Binding(get: { settings.mode }, set: { mode in save(SupervisorSettingsUpdate(mode: mode)) })
    }

    private func capBinding(_ key: WritableKeyPath<SupervisorCaps, Int>) -> Binding<Int> {
        Binding(get: { settings.caps[keyPath: key] }, set: { n in
            var caps = settings.caps
            caps[keyPath: key] = n
            save(SupervisorSettingsUpdate(caps: caps))
        })
    }

    /// The toggle reads "can't": on means `phoneWrites` is false.
    private var phoneBlockedBinding: Binding<Bool> {
        Binding(get: { !settings.phoneWrites }, set: { blocked in save(SupervisorSettingsUpdate(phoneWrites: !blocked)) })
    }

    private func save(_ update: SupervisorSettingsUpdate) {
        if snapshot { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let saved = try await store.api.setSupervisorSettings(update)
                settings = saved
                store.supervisorSettings = saved
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// `--render-supervisor-settings <dir>`: Settings → Supervisor off screen in two states (fixtures), then exits.
@MainActor
enum SupervisorSettingsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        func draw(_ name: String, _ settings: SupervisorSettings) {
            let store = AppStore(demo: true)
            let host = NSHostingView(rootView: SupervisorSettingsView(initial: settings).environment(store).environment(\.renderingSnapshot, true)
                .background(Theme.surface).environment(\.colorScheme, .dark))
            host.appearance = NSAppearance(named: .darkAqua)
            host.frame = NSRect(origin: .zero, size: host.fittingSize)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
            host.cacheDisplay(in: host.bounds, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
            print(name)
        }
        draw("1-on", .defaults)
        draw("2-read-only-phone-blocked", SupervisorSettings(mode: .readOnly, caps: SupervisorCaps(perTurn: 3, perWorkspacePerHour: 4, unansweredPerWorkspace: 1, turnsPerDay: 40), phoneWrites: false))
        exit(0)
    }
}
