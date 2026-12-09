import AppKit
import SwiftUI

/// Colours for the screen. The 16 ANSI slots are tuned for the app's dark page; 16–255 are the xterm cube and grey ramp.
enum AnsiPalette {
    static let base: [UInt32] = [
        0x1E1E22, 0xF87171, 0x34D399, 0xFBBF24, 0x60A5FA, 0xC084FC, 0x22D3EE, 0xD4D4D8,
        0x52525B, 0xFCA5A5, 0x6EE7B7, 0xFDE68A, 0x93C5FD, 0xD8B4FE, 0x67E8F9, 0xFAFAFA,
    ]

    static func color(_ c: AnsiColor) -> Color {
        switch c {
        case let .rgb(r, g, b): return Color(red: Double(r) / 255, green: Double(g) / 255, blue: Double(b) / 255)
        case let .indexed(i):
            if i < 16 { return Color(hex: base[i]) }
            if i < 232 {
                let n = i - 16
                let level = { (v: Int) in v == 0 ? 0.0 : (55.0 + Double(v) * 40.0) / 255.0 }
                return Color(red: level(n / 36), green: level((n / 6) % 6), blue: level(n % 6))
            }
            let g = (8.0 + Double(i - 232) * 10.0) / 255.0
            return Color(red: g, green: g, blue: g)
        }
    }
}

/// A screen as one attributed text: the runs' colours and weights, the cursor drawn as a reversed cell.
enum TakeoverText {
    static let size: CGFloat = 12
    static let defaultFg = Color(hex: 0xE4E4E7)
    static let defaultBg = Theme.page

    static func attributed(rows: [[AnsiRun]], cursor: TakeoverCursor?, showCursor: Bool) -> AttributedString {
        var out = AttributedString()
        for (y, row) in rows.enumerated() {
            var runs = row
            if showCursor, let cursor, cursor.visible, cursor.y == y { runs = AnsiLine.withCursor(runs, at: cursor.x) }
            if runs.isEmpty { runs = [AnsiRun(text: " ", style: AnsiStyle())] }
            for run in runs { out.append(piece(run)) }
            if y < rows.count - 1 { out.append(AttributedString("\n")) }
        }
        return out
    }

    private static func piece(_ run: AnsiRun) -> AttributedString {
        var s = AttributedString(run.text)
        let st = run.style
        var fg = st.fg.map(AnsiPalette.color) ?? defaultFg
        var bg = st.bg.map(AnsiPalette.color)
        if st.reverse { let f = fg; fg = bg ?? defaultBg; bg = f }
        var font = Theme.mono(size, st.bold ? .bold : .regular)
        if st.italic { font = font.italic() }
        s.font = font
        s.foregroundColor = st.dim ? fg.opacity(0.6) : fg
        if let bg { s.backgroundColor = bg }
        if st.underline { s.underlineStyle = .single }
        if st.strike { s.strikethroughStyle = .single }
        return s
    }
}

/// A Session's real terminal: the screen the server streams, and, once you take over, your keys sent back as typed.
/// What it draws: text, the 16/256/true colours, bold, dim, italic, underline, reverse, strike, the cursor. What it doesn't:
/// mouse, scrollback beyond the screen, hyperlinks, images, a resize of the Session's terminal (the view follows its size).
struct TakeoverView: View {
    var session: TakeoverSession
    var onExit: () -> Void
    @State private var focusTick = 0
    @Environment(\.renderingSnapshot) private var rendering

    var body: some View {
        VStack(spacing: 0) {
            TakeoverBar(session: session, onExit: onExit)
            if let notice = session.notice {
                Text(notice)
                    .font(Theme.font(12))
                    .foregroundStyle(Theme.warning)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14).padding(.vertical, 7)
                    .background(Theme.warning.opacity(0.08))
            }
            ZStack {
                screen
                    .background { TerminalKeyCatcher(active: session.controlling, focusTick: focusTick) { session.send($0) } }
                overlay
            }
            .background(TakeoverText.defaultBg)
            .overlay(Rectangle().strokeBorder(session.controlling ? Theme.ok.opacity(0.7) : Color.clear, lineWidth: 1.5))
            .contentShape(Rectangle())
            .onTapGesture { focusTick += 1 }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(session.controlling ? "Terminal, you are in control" : "Terminal, view only")
        }
        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMd))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(session.controlling ? Theme.ok.opacity(0.5) : Theme.line))
        .task { session.start() }
        .onDisappear { onExit() }
    }

    @ViewBuilder private var screen: some View {
        let text = Text(TakeoverText.attributed(rows: session.rows, cursor: session.cursor, showCursor: session.controlling)).fixedSize()
        if rendering {
            text.padding(10).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
            ScrollView([.horizontal, .vertical]) { text.padding(10).textSelection(.enabled) }
                .scrollIndicators(.automatic)
                .defaultScrollAnchor(.topLeading)
        }
    }

    @ViewBuilder private var overlay: some View {
        switch session.phase {
        case .connecting where session.rows.isEmpty:
            ProgressView().controlSize(.small)
        case let .closed(reason), let .failed(reason):
            Text(reason)
                .font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                .multilineTextAlignment(.center)
                .padding(16).frame(maxWidth: 420)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink2))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
        default:
            EmptyView()
        }
    }
}

/// The strip above the terminal: who is in control, and the one button that changes it.
struct TakeoverBar: View {
    var session: TakeoverSession
    var onExit: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(dot).frame(width: 8, height: 8)
            Text(status).font(Theme.font(13, .semibold)).foregroundStyle(session.controlling ? Theme.ok : Theme.textStrong)
                .lineLimit(1)
            if session.reconnecting { Text("Reconnecting…").font(Theme.font(12)).foregroundStyle(Theme.warning) }
            Text(detail).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 8)
            if session.controlling {
                Button("Release", systemImage: "hand.raised.slash") { Task { await session.release() } }
                    .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.textStrong))
                    .keyboardShortcut(".", modifiers: .command)
                    .help("Give control back (⌘.). The terminal stays on screen, view only.")
            } else if session.phase == .live {
                Button(session.heldElsewhere ? "Take over anyway" : "Take over", systemImage: "keyboard") { Task { await session.take(force: session.heldElsewhere) } }
                    .buttonStyle(QuietButtonStyle(fill: Theme.accent, foreground: .white))
                    .disabled(session.claiming)
                    .help("Type into this terminal: every key goes to it exactly as typed.")
            }
            Button(action: onExit) { Image(systemName: "xmark") }
                .buttonStyle(QuietButtonStyle(fill: Theme.ink2, foreground: Theme.textFaint, horizontal: 8))
                .help("Back to chat")
                .accessibilityLabel("Back to chat")
        }
        .padding(.horizontal, 14).padding(.vertical, 9)
        .background(session.controlling ? Theme.ok.opacity(0.10) : Theme.ink2.opacity(0.6))
    }

    private var dot: Color { session.controlling ? Theme.ok : session.heldElsewhere ? Theme.warning : Theme.textFaint }

    private var status: String {
        if session.controlling { return "You are in control" }
        if session.heldElsewhere { return "Another window is in control" }
        return "View only"
    }

    private var detail: String {
        var parts: [String] = []
        if !session.runner.isEmpty { parts.append(session.runner == "cloud" ? "Cloud box" : "This Mac") }
        if session.cols > 0 { parts.append("\(session.cols)×\(session.rowCount)") }
        if session.controlling { parts.append("keys go to the terminal as typed · ⌘. releases") }
        return parts.joined(separator: " · ")
    }
}
