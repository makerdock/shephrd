import AppKit
import SwiftUI

/// `--render-agent-config <dir>`: the Outdated banner in every state, narrow and worst-case (a 300-character name, 200
/// outdated Sessions, one-letter and emoji names), the Apply to all sheet, the Settings rows, and the Workspace agent's
/// switching, fell-back and Revert strips, from fixtures, then exits.
@MainActor
enum AgentConfigSnapshot {
    private static func row(_ id: String, _ name: String, _ harness: String = "codex", phase: SessionConfigPhase = .outdated, busy: Bool = false, error: String? = nil) -> SessionConfigRow {
        SessionConfigRow(id: id, workspaceId: "w", name: name, harness: harness, phase: phase, busy: busy, error: error)
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

        func draw<V: View>(_ name: String, width: CGFloat, scheme: ColorScheme = .dark, model: AgentConfigModel = AgentConfigModel(), @ViewBuilder _ view: () -> V) {
            let store = AppStore(demo: true)
            let content = view()
                .environment(store).environment(\.renderingSnapshot, true)
                .padding(20).frame(width: width, alignment: .leading)
                .background(Theme.page).environment(\.colorScheme, scheme)
            let host = NSHostingView(rootView: content)
            host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: max(host.fittingSize.height, 10)))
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

        func banner(_ r: SessionConfigRow, count: Int = 4) -> some View {
            OutdatedBanner(row: r, target: "claude", movableCount: count, onSwitch: {}, onApplyAll: {}, onCancel: {}, onDismiss: {})
        }
        let long = String(repeating: "feature/very-long-session-name-", count: 10) + "end"
        func report(_ rows: [SessionConfigRow], total: Int? = nil, auto: Bool = false) -> AgentConfigReport {
            AgentConfigReport(target: "claude", autoMoveSessions: auto, sessions: rows, total: total ?? rows.count)
        }

        // The banner: every state, dark and light, wide and narrow.
        for (scheme, suffix) in [(ColorScheme.dark, ""), (.light, "-light")] {
            draw("1-banner-states\(suffix)", width: 720, scheme: scheme) {
                VStack(alignment: .leading, spacing: 10) {
                    banner(row("a", "Checkout"))
                    banner(row("b", "Checkout", busy: true))
                    banner(row("c", "Checkout", phase: .queued))
                    banner(row("d", "Checkout", phase: .switching))
                    banner(row("e", "Checkout", phase: .failed, error: "Codex login required on this machine."))
                    banner(row("f", "Checkout"), count: 1)
                }
            }
        }
        draw("2-banner-narrow", width: 340) {
            VStack(alignment: .leading, spacing: 10) {
                banner(row("a", "Checkout", busy: true))
                banner(row("e", "Checkout", phase: .failed, error: String(repeating: "A long failure reason that has to wrap. ", count: 6)))
                banner(row("c", "Checkout", phase: .queued))
            }
        }

        // The Apply to all sheet: ordinary, then 200 Sessions with unbreakable and odd names.
        let few = report([row("a", "Checkout flow", busy: true), row("b", "Billing"), row("c", "Docs", "devin"), row("d", "Flaky test", phase: .failed, error: "x")])
        let many = report((0..<40).map { i in
            row("s\(i)", i == 0 ? long : i == 1 ? "A" : i == 2 ? "🚀 ship it" : i == 3 ? "日本語のセッション名" : i == 4 ? "" : "Session \(i)", i % 3 == 0 ? "devin" : "codex", busy: i % 4 == 0)
        }, total: 200)
        for (name, rep) in [("3-sheet", few), ("4-sheet-worst-case", many)] {
            let model = AgentConfigModel()
            model.load(rep)
            draw(name, width: 520, model: model) { ApplyToAllSheet(model: model) }
        }

        // Settings rows: 4 outdated, none, and the opt-in on.
        for (name, rep) in [("5-settings-outdated", few), ("5-settings-clean", report([])), ("5-settings-auto-on", report([], auto: true))] {
            let model = AgentConfigModel()
            model.load(rep)
            draw(name, width: 640, model: model) {
                SettingsSection(title: "Agents") { AgentConfigSettingsRows(model: model) }
            }
        }

        // The Workspace agent: switching (turn, approval, stalled), fell back, and the one-click Revert.
        func agent(_ status: WorkspaceAgentStatus, _ c: AgentConfigState) -> WorkspaceAgentState {
            var s = WorkspaceAgentState.off("w"); s.status = status; s.config = c; return s
        }
        draw("6-workspace-agent", width: 720) {
            VStack(alignment: .leading, spacing: 10) {
                WorkspaceAgentConfigStrip(state: agent(.working, AgentConfigState(phase: .switching, waitingOn: "turn")), onRevert: {})
                WorkspaceAgentConfigStrip(state: agent(.waiting, AgentConfigState(phase: .switching, waitingOn: "approval")), onRevert: {})
                WorkspaceAgentConfigStrip(state: agent(.working, AgentConfigState(phase: .switching, waitingOn: "turn", stalled: true)), onRevert: {})
                WorkspaceAgentConfigStrip(state: agent(.idle, AgentConfigState(phase: .failed, error: "The new config didn't start (codex login required). Back on the previous one.", revertable: true)), onRevert: {})
                WorkspaceAgentConfigStrip(state: agent(.error, AgentConfigState(phase: .current, revertable: true)), onRevert: {})
                WorkspaceAgentConfigStrip(state: agent(.error, AgentConfigState(phase: .current, revertable: true)), reverting: true, onRevert: {})
            }
        }
        exit(0)
    }
}
