import SwiftUI

/// The mark on a cloud Session's chat while its tab is not attached to its box: a small icon, no text. Hover (and
/// VoiceOver) say what happened and how old the screen shown is. It is the only sign; it goes when the link is back.
struct CloudLinkIcon: View {
    var link: CloudLink
    var hasCache: Bool
    var now = Date()

    var body: some View {
        Image(systemName: link.state == "reconnecting" ? "arrow.triangle.2.circlepath" : "icloud.slash")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(link.state == "detached" ? Theme.warning : Theme.text)
            .contentTransition(.symbolEffect(.replace))
            .motion(Motion.quick, value: link.state)
            .padding(6)
            .help(CloudLinkNotice.label(link, hasCache: hasCache, now: now))
            .accessibilityLabel(CloudLinkNotice.label(link, hasCache: hasCache, now: now))
    }
}

/// The last screen the server kept from while the tab was attached, read-only, a little dimmed, with the icon in its
/// corner. Only shown when something was kept; with nothing the chat is its usual empty state (with the icon).
struct CloudLinkScreen: View {
    var link: CloudLink
    var screen: String
    var now = Date()
    /// Off-screen renders (`ImageRenderer`) draw no `ScrollView`, so they show the text bare.
    @Environment(\.renderingSnapshot) private var rendering

    var body: some View {
        let text = CloudLinkNotice.tail(screen, lines: 60)
        Group {
            if rendering {
                Text(text).font(Theme.mono(11)).foregroundStyle(Theme.text).padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.line))
            } else {
                // Selectable, scrolls sideways: a screen is as wide as the box's terminal was.
                TerminalBlock(text: text)
            }
        }
            .frame(maxWidth: 620)
            .opacity(0.9)
            .overlay(alignment: .topTrailing) { CloudLinkIcon(link: link, hasCache: true, now: now) }
    }
}

/// One quiet line under a cloud Session's messages while something about its chat is off: the mirror is down (the chat is
/// still live from the box), the box does not answer (the last messages stay), or the box is paused or deleted. Nothing
/// when all is well. The words are `CloudChatNotice.strip`.
struct CloudChatStrip: View {
    var chat: CloudChatState?
    var link: CloudLink?

    var body: some View {
        if chat?.reason != nil {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                if let text = CloudChatNotice.strip(chat, link: link, now: NoTranscriptView.renderNow ?? ctx.date) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: chat?.reason == "mirror-down" ? "arrow.triangle.2.circlepath" : "icloud.slash").font(.system(size: 11, weight: .medium))
                        Text(text).font(Theme.font(12.5)).fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(chat?.reason == "reading-failed" ? Theme.warning : Theme.text)
                    .frame(maxWidth: 620, alignment: .leading)
                    .accessibilityElement(children: .combine)
                    .motionTransition(Motion.item)
                }
            }
        }
    }
}
