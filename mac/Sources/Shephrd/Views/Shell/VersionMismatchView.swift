import AppKit
import SwiftUI

/// Over the whole window while this app and its server can't work together (`VersionMismatch.swift`): which side is
/// behind, and the one button that updates it. The server switcher and Settings stay in reach, and "Not now" uncovers the
/// app. It goes away by itself once they match.
struct VersionMismatchOverlay: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    /// What it came up for, kept while it fades out (nothing is behind any more then).
    @State private var shown: VersionMismatch = .server

    var body: some View {
        let mismatch = store.mismatch ?? shown
        VStack(spacing: 0) {
            SetupChrome().padding(.horizontal, 40)
            VStack(spacing: 24) {
                ShephrdMark().fill(Theme.textStrong).frame(width: 44, height: 44).accessibilityHidden(true)
                VersionMismatchCard(mismatch: mismatch, centered: true)
                Button("Not now") { store.mismatchDismissed = true }
                    .buttonStyle(.plain)
                    .font(Theme.font(13)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .contentShape(Rectangle())
                    .help("Use the app as it is. Some of it won't work.")
            }
            .frame(maxWidth: 520)
            .padding(.horizontal, 40)
            .padding(.bottom, 52)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.page)
        .contentShape(Rectangle())
        .accessibilityAddTraits(.isModal)
        .onAppear {
            shown = mismatch
            store.showPalette = false
        }
        // Nothing typed goes to the app underneath.
        .background { if !rendering { ResignsFocus() } }
        .onChange(of: store.mismatch) { _, new in if let new { shown = new } }
        .task(id: store.serverId) {
            guard !rendering else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                await store.recheckMismatch()
            }
        }
    }
}

/// The mismatch and its button: in the overlay, and in place of what Settings can't show (Setup, Updates).
struct VersionMismatchCard: View {
    @Environment(AppStore.self) private var store
    var mismatch: VersionMismatch
    var centered = false
    @State private var copied = false

    var body: some View {
        let phase = store.phase(of: mismatch)
        let alignment: HorizontalAlignment = centered ? .center : .leading
        VStack(alignment: alignment, spacing: centered ? 20 : 14) {
            VStack(alignment: alignment, spacing: 6) {
                Text(title)
                    .font(Theme.font(centered ? 40 : 15, centered ? .bold : .semibold)).tracking(centered ? -1.8 : -0.15).foregroundStyle(Theme.textStrong)
                    .accessibilityAddTraits(.isHeader)
                Text(line(phase)).font(Theme.font(centered ? 15 : 12.5)).foregroundStyle(Theme.text).lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .multilineTextAlignment(centered ? .center : .leading)
            action(phase)
            if let note = note(phase) {
                Text(note).font(Theme.font(12)).foregroundStyle(Theme.text)
                    .multilineTextAlignment(centered ? .center : .leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: centered ? .center : .leading)
        // The step, the failure or the command replacing the button: they cross over, they do not jump.
        .motion(value: phase)
    }

    @ViewBuilder private func action(_ phase: MismatchPhase) -> some View {
        switch phase {
        case .ready:
            primary(mismatch == .server ? "Update server" : "Update app", action: update)
        case .updating(let step):
            HStack(spacing: 10) {
                Spinner(size: 14)
                Text("\(step)…").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
            }
            .frame(minHeight: 28)
            .accessibilityElement(children: .combine)
        case .failed(let reason):
            Text(reason).font(Theme.font(12.5)).foregroundStyle(Theme.warning)
                .multilineTextAlignment(centered ? .center : .leading)
                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            primary("Retry", action: update)
        case .command(let command):
            Text(command).font(Theme.mono(11.5)).foregroundStyle(Theme.textStrong).lineSpacing(3)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Theme.canvas))
            primary(copied ? "Copied" : "Copy command") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(command, forType: .string)
                copied = true
            }
            .onChange(of: command) { copied = false }
            .task(id: copied) {
                guard copied else { return }
                try? await Task.sleep(for: .seconds(2))
                copied = false
            }
        }
    }

    @ViewBuilder private func primary(_ title: String, action: @escaping () -> Void) -> some View {
        // Return presses it in the overlay; a card inside Settings doesn't claim the key.
        if centered {
            Button(title, action: action).buttonStyle(PrimaryButtonStyle()).keyboardShortcut(.defaultAction)
        } else {
            Button(title, action: action).buttonStyle(PrimaryButtonStyle())
        }
    }

    private func update() { Task { await store.applyUpdate(mismatch) } }

    private var name: String { store.isRemote ? store.serverName : "The server on this Mac" }

    private var title: String { mismatch == .server ? "Update the server" : "Update the app" }

    private func line(_ phase: MismatchPhase) -> String {
        switch (mismatch, phase) {
        case (.server, .command): return "\(name) is older than this app, and too old to update itself."
        case (.server, _): return "\(name) is older than this app."
        case (.app, .command) where store.mismatch != .app: return "The server on this Mac builds app updates, and it is too old to."
        case (.app, .command): return "This app is older than \(store.isRemote ? store.serverName : "its server"), and the server on this Mac that builds it is too old to."
        case (.app, _): return "This app is older than \(store.isRemote ? store.serverName : "the server on this Mac")."
        }
    }

    private func note(_ phase: MismatchPhase) -> String? {
        switch (mismatch, phase) {
        case (.server, .command) where !store.updateCommandRunsHere:
            return "Run it in a terminal on \(store.serverName) itself. The server restarts, which interrupts a Workspace agent in the middle of a turn."
        case (_, .command): return "Run it in Terminal on this Mac. The server restarts, which interrupts a Workspace agent in the middle of a turn."
        case (.server, _): return "The server restarts. Sessions keep running; a Workspace agent in the middle of a turn is interrupted."
        case (.app, _): return "Building takes a few minutes, then the app opens again."
        }
    }
}

/// Takes keyboard focus away from whatever had it in this view's own window (not the key window: a background
/// window's overlay mustn't steal typing from the one in front).
private struct ResignsFocus: NSViewRepresentable {
    final class View: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            window?.makeFirstResponder(nil)
        }
    }

    func makeNSView(context: Context) -> View { View() }
    func updateNSView(_ nsView: View, context: Context) {}
}
