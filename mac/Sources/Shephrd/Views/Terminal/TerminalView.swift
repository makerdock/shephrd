import AppKit
import SwiftUI

/// The Terminal window's content: the server of the window used last, like Developer Tools and Settings.
struct TerminalRoot: View {
    @Environment(StoreRegistry.self) private var registry

    var body: some View {
        if registry.needsOnboarding {
            Text("Connect to a server first.").foregroundStyle(Theme.textFaint).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let id = registry.lastServer
            TerminalHost(store: registry.store(for: id))
                .id(id)
                .preferredColorScheme(.dark)
        }
    }
}

private struct TerminalHost: View {
    @State private var session: TerminalSession

    init(store: AppStore) { _session = State(initialValue: TerminalSession(transport: APITerminalTransport(api: store.api))) }

    var body: some View { TerminalScreen(session: session) }
}

/// A shell on the machine running the Shephrd server: scrollback, the folder in the prompt, history on ↑/↓, Return runs,
/// ⌃C (or ⌘.) stops. Quiet on purpose: the app's own surfaces and type, no fake retro chrome.
struct TerminalScreen: View {
    let session: TerminalSession
    @FocusState private var focused: Bool
    @State private var copied = false
    @Environment(\.renderingSnapshot) private var rendering

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider().overlay(Theme.line)
            TerminalTextView(session: session)
                .overlay { stateOverlay }
            Divider().overlay(Theme.line)
            if case .closed(let reason) = session.phase { closedBar(reason) }
            inputBar
        }
        .background(Theme.canvas)
        .frame(minWidth: 560, minHeight: 320)
        .task {
            guard !rendering else { return }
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
                .font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                .lineLimit(1).truncationMode(.head)
                .help("The folder this shell is in, on the machine running the Shephrd server.")
            statusChip
            Spacer(minLength: 8)
            if let note = session.reconnecting {
                Text("Reconnecting… \(note)").font(Theme.font(11)).foregroundStyle(Theme.warning).lineLimit(1)
            }
            iconButton("stop.fill", help: "Stop the running command (⌃C or ⌘.)", tint: session.running ? Theme.destructive : Theme.iconFaint) { Task { await session.interrupt() } }
                .keyboardShortcut(".", modifiers: .command)
                .disabled(!session.running)
            iconButton(copied ? "checkmark" : "doc.on.doc", help: "Copy output", tint: copied ? Theme.ok : Theme.icon) { copy() }
                .disabled(session.output.isEmpty)
            iconButton("trash", help: "Clear the screen (⌃L)", tint: Theme.icon) { session.clear() }
            iconButton("arrow.clockwise", help: "Start a new shell: ends this one and anything it started", tint: Theme.icon) { Task { await session.newShell() } }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Theme.chrome)
    }

    @ViewBuilder private var statusChip: some View {
        if session.running {
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini).scaleEffect(0.8)
                Text("Running").font(Theme.font(11, .medium)).foregroundStyle(Theme.accent)
            }
        } else if let code = session.lastExit, code != 0 {
            Text(code == 130 ? "Stopped" : "exit \(code)").font(Theme.font(11, .medium)).foregroundStyle(Theme.warning)
        }
    }

    private func iconButton(_ symbol: String, help: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11.5, weight: .medium)).foregroundStyle(tint)
                .frame(width: 26, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(help)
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
            if session.output.isEmpty { ProgressView().controlSize(.small) }
        case .failed(let message):
            VStack(spacing: 10) {
                Image(systemName: "lock.slash").font(.system(size: 20)).foregroundStyle(Theme.iconFaint)
                Text("Can't open a terminal").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                Text(message).font(Theme.font(12)).foregroundStyle(Theme.text).multilineTextAlignment(.center).frame(maxWidth: 360)
                Button("Try again") { Task { await session.open() } }.buttonStyle(.bordered).controlSize(.small)
            }
            .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.canvas)
        case .ready, .closed:
            EmptyView()
        }
    }

    private func closedBar(_ reason: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.circle").foregroundStyle(Theme.warning)
            Text(reason).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
            Spacer()
            Button("New shell") { Task { await session.newShell() } }.buttonStyle(.bordered).controlSize(.small)
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Theme.surface)
    }

    // MARK: Input

    private var inputBar: some View {
        @Bindable var session = session
        return HStack(spacing: 6) {
            Text(session.prompt).font(Theme.mono(12.5, .medium)).foregroundStyle(Theme.accent).lineLimit(1).truncationMode(.head)
                .frame(maxWidth: 260, alignment: .leading).fixedSize(horizontal: true, vertical: false)
            Text("$").font(Theme.mono(12.5)).foregroundStyle(Theme.textFaint)
            TextField("", text: $session.input, prompt: Text(session.running ? "Running. ⌃C to stop" : "Command").foregroundStyle(Theme.textFaint))
                .textFieldStyle(.plain)
                .font(Theme.mono(12.5)).foregroundStyle(Theme.textStrong)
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
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(Theme.surface)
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
        text.textContainerInset = NSSize(width: 14, height: 10)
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
                    .foregroundColor: NSColor(Theme.textStrong).withAlphaComponent(0.9), .paragraphStyle: style]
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
