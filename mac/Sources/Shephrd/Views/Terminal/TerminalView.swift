import AppKit
import SwiftUI

/// A Terminal tab's page: a shell on the machine running the Shephrd server: scrollback, the folder in the prompt, history on ↑/↓, Return runs,
/// ⌃C (or ⌘.) stops. Quiet on purpose: the app's own surfaces and type, no fake retro chrome.
///
/// Aqua redesign: for that same reason it has no dark ground of its own. It is paper and ink like the rest of the app
/// (white in light, near-black in dark), with a mono face throughout and hairlines between its three bands. Its phase
/// changes (connecting, failed, the shell ending, a command running) animate through `Motion`; the scrollback itself
/// never does.
struct TerminalScreen: View {
    let session: TerminalSession
    @FocusState private var focused: Bool
    @State private var copied = false
    @Environment(\.renderingSnapshot) private var rendering

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: 1)
            TerminalTextView(session: session)
                .overlay { stateOverlay }
            if case .closed(let reason) = session.phase { closedBar(reason).motionTransition(Motion.panel(.bottom)) }
            inputBar
        }
        .background(Theme.page)
        .motion(value: session.phase)
        .motion(Motion.quick, value: session.running)
        .motion(Motion.quick, value: session.reconnecting)
        .frame(minWidth: 560, minHeight: 320)
        .task {
            guard !rendering else { return }
            // The page is on screen again: listen to this tab's own shell again. Opening it is the store's job.
            await session.open()
        }
        .onAppear { focused = true }
        .onChange(of: session.phase) { _, phase in if phase == .ready { focused = true } }
        .onDisappear { session.stop() }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "terminal").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.icon)
            Text(session.cwd.isEmpty ? "Server machine" : session.cwd)
                .font(Theme.mono(12)).foregroundStyle(Theme.textStrong)
                .lineLimit(1).truncationMode(.head)
                .help("The folder this shell is in, on the machine running the Shephrd server.")
            statusChip
            Spacer(minLength: 8)
            if let note = session.reconnecting {
                Text("Reconnecting… \(note)").font(Theme.font(11.5)).foregroundStyle(Theme.warning).lineLimit(1)
                    .transition(.opacity)
            }
            iconButton("stop.fill", help: "Stop the running command (⌃C or ⌘.)", tint: session.running ? Theme.destructive : Theme.iconFaint) { Task { await session.interrupt() } }
                .keyboardShortcut(".", modifiers: .command)
                .disabled(!session.running)
            iconButton(copied ? "checkmark" : "doc.on.doc", help: "Copy output", tint: copied ? Theme.ok : Theme.icon) { copy() }
                .disabled(session.output.isEmpty)
            iconButton("trash", help: "Clear the screen (⌃L)", tint: Theme.icon) { session.clear() }
            iconButton("arrow.clockwise", help: "Start a new shell: ends this one and anything it started", tint: Theme.icon) { Task { await session.newShell() } }
        }
        .padding(.horizontal, 20).padding(.vertical, 9)
        .background(Theme.page)
    }

    @ViewBuilder private var statusChip: some View {
        if session.running {
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini).scaleEffect(0.8)
                Text("Running").font(Theme.font(11.5, .medium)).foregroundStyle(Theme.textStrong)
            }
            .padding(.horizontal, 9).padding(.vertical, 3)
            .overlay(Capsule().strokeBorder(Theme.line))
            .motionTransition(Motion.item)
        } else if let code = session.lastExit, code != 0 {
            Text(code == 130 ? "Stopped" : "exit \(code)").font(Theme.mono(11, .medium)).foregroundStyle(Theme.warning)
                .padding(.horizontal, 9).padding(.vertical, 3)
                .overlay(Capsule().strokeBorder(Theme.line))
                .motionTransition(Motion.item)
        }
    }

    private func iconButton(_ symbol: String, help: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11.5, weight: .medium)).foregroundStyle(tint)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 28, height: 28).contentShape(Circle())
        }
        .buttonStyle(ComposerIconButtonStyle()).help(help).accessibilityLabel(help)
    }

    private func copy() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(session.output, forType: .string)
        copied = true
        Task { try? await Task.sleep(for: .seconds(1.2)); copied = false }
    }

    // MARK: States

    @ViewBuilder private var stateOverlay: some View {
        switch session.phase {
        case .connecting:
            if session.output.isEmpty { ProgressView().controlSize(.small).transition(.opacity) }
        case .failed(let message):
            // Aqua redesign: set like a page's empty state, a tight title, one sentence, one ink button.
            VStack(alignment: .leading, spacing: 10) {
                Text("Can't open a terminal").font(Theme.font(24, .bold)).tracking(-0.8).foregroundStyle(Theme.textStrong)
                Text(message).font(Theme.font(14)).foregroundStyle(Theme.text).frame(maxWidth: 420, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Try again") { Task { await session.retry() } }.buttonStyle(ChatButtonStyle(kind: .ink)).padding(.top, 6)
            }
            .padding(40).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).background(Theme.page)
            .motionTransition(Motion.pageSwap)
        case .ready, .closed:
            EmptyView()
        }
    }

    private func closedBar(_ reason: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.circle").foregroundStyle(Theme.warning)
            Text(reason).font(Theme.font(13)).foregroundStyle(Theme.textStrong).lineLimit(2)
            Spacer()
            Button("New shell") { Task { await session.newShell() } }.buttonStyle(ChatButtonStyle(kind: .ink, size: 12.5, horizontal: 13, vertical: 6))
        }
        // The mocks' `.note`: the sidebar's ground, radius 12, no border.
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
        .padding(.horizontal, 20).padding(.bottom, 10)
    }

    // MARK: Input

    private var inputBar: some View {
        @Bindable var session = session
        return HStack(spacing: 6) {
            Text(session.prompt).font(Theme.mono(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.head)
                .frame(maxWidth: 260, alignment: .leading).fixedSize(horizontal: true, vertical: false)
            Text("$").font(Theme.mono(13)).foregroundStyle(Theme.text)
            TextField("", text: $session.input, prompt: Text(session.running ? "Running. ⌃C to stop" : "Command").foregroundStyle(Theme.text))
                .textFieldStyle(.plain)
                .font(Theme.mono(13)).foregroundStyle(Theme.textStrong)
                .autocorrectionDisabled()
                .focused($focused)
                .disabled(session.phase != .ready)
                .onSubmit { Task { await session.submit() } }
                .onKeyPress(.upArrow) { session.previousCommand(); return .handled }
                .onKeyPress(.downArrow) { session.nextCommand(); return .handled }
                .onKeyPress(phases: .down) { press in
                    guard press.modifiers == .control else { return .ignored }
                    if press.characters == "c" || press.characters == "\u{03}" { Task { await session.interrupt() }; return .handled }
                    if press.characters == "l" || press.characters == "\u{0C}" { session.clear(); return .handled }
                    return .ignored
                }
        }
        // Aqua redesign: the composer's shape, a capsule with a 1.5 pt ink border (a hairline while the shell isn't
        // ready), so the place you type looks the same in a chat and in a terminal.
        .padding(.horizontal, 18).frame(minHeight: 46)
        .overlay(Capsule().strokeBorder(session.phase == .ready ? Theme.ink : Theme.line, lineWidth: 1.5))
        .contentShape(Capsule())
        .onTapGesture { focused = true }
        .padding(.horizontal, 20).padding(.top, 4).padding(.bottom, 16)
        .background(Theme.page)
    }
}

/// The scrollback: a read-only `NSTextView`, which selects, copies and scrolls long output natively and takes a chunk
/// at a time without laying everything out again. Follows the end while you are at the bottom, stays put once you scroll up.
struct TerminalTextView: NSViewRepresentable {
    let session: TerminalSession

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.hasHorizontalScroller = false
        scroll.scrollerStyle = .overlay
        let text = scroll.documentView as! NSTextView
        text.isEditable = false
        text.isSelectable = true
        text.drawsBackground = false
        text.isRichText = false
        text.textContainerInset = NSSize(width: 20, height: 12)
        text.setAccessibilityLabel("Terminal output")
        let c = context.coordinator
        c.text = text
        c.scroll = scroll
        c.replace(session.output)
        session.onChange = { [weak c] change in c?.apply(change) }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {}

    @MainActor
    final class Coordinator {
        weak var text: NSTextView?
        weak var scroll: NSScrollView?
        private let attributes: [NSAttributedString.Key: Any] = {
            let style = NSMutableParagraphStyle()
            style.lineHeightMultiple = 1.18
            style.lineBreakMode = .byCharWrapping
            return [.font: NSFont(name: "JetBrains Mono", size: 12) ?? NSFont.monospacedSystemFont(ofSize: 12, weight: .regular),
                    // The theme's own dynamic colour, so the scrollback follows a light/dark switch (an alpha copy
                    // of it was resolved once, for whichever appearance was current when the tab opened).
                    .foregroundColor: NSColor(Theme.textStrong), .paragraphStyle: style]
        }()

        func apply(_ change: TerminalSession.Change) {
            switch change {
            case .append(let s): append(s)
            case .reset(let s): replace(s)
            }
        }

        func replace(_ s: String) {
            text?.textStorage?.setAttributedString(NSAttributedString(string: s, attributes: attributes))
            text?.scrollToEndOfDocument(nil)
        }

        private func append(_ s: String) {
            guard let text, let scroll else { return }
            let bottom = scroll.documentVisibleRect.maxY >= (scroll.documentView?.bounds.maxY ?? 0) - 24
            text.textStorage?.append(NSAttributedString(string: s, attributes: attributes))
            if bottom { text.scrollToEndOfDocument(nil) }
        }
    }
}
