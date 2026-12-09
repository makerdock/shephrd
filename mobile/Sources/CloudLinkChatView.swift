import SwiftUI

/// A cloud Session's chat while its tab is not attached to its box (`CloudSessionInfo.link`): the last screen the Mac's
/// server kept from while it was attached, with a small icon in its corner and no text (hover-less on a phone: VoiceOver
/// reads `CloudLinkNotice.label`, shared with the Mac). With nothing kept, `CloudLinkChatView` is the icon alone.
struct CloudLinkChatView: View {
    var link: CloudLink
    /// The server's cached screen (`MobileStore.terminals`), nil or blank when none was kept.
    var screen: String?
    /// What the chat says when nothing was kept: its usual empty text.
    var emptyText = "No messages yet."
    var now = Date()

    var body: some View {
        let kept = CloudLinkNotice.kept(screen)
        let icon = Image(systemName: link.state == "reconnecting" ? "arrow.triangle.2.circlepath" : "icloud.slash")
            .font(Theme.text(.footnote, .medium))
            .foregroundStyle(link.state == "detached" ? Theme.needsText : Theme.text3)
            .padding(8)
            .accessibilityLabel(CloudLinkNotice.label(link, hasCache: kept != nil, now: now))
        if let kept {
            // The newest lines, scrolling sideways: a screen is as wide as the box's terminal was.
            ScrollView(.horizontal) {
                Text(CloudLinkNotice.tail(kept, lines: 40)).font(.caption.monospaced()).foregroundStyle(Theme.text2)
                    .textSelection(.enabled).fixedSize(horizontal: true, vertical: true).padding(12)
            }
            .scrollIndicators(.hidden)
            .frame(maxWidth: .infinity, alignment: .leading).card()
            .opacity(0.9)
            .overlay(alignment: .topTrailing) { icon }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                HStack { Spacer(); icon }
                Text(emptyText).font(Theme.text(.callout)).foregroundStyle(Theme.text2)
            }
        }
    }
}

#if DEBUG
/// `-cloudLinkFixture [before|cached|reconnecting|paused|none|old|huge]`: a dropped cloud Session's chat on made-up data (the icon alone marks it),
/// no server, for screenshots. `before` is today's blank chat; `none`, `old` and `huge` are the worst cases.
struct CloudLinkFixtureScreen: View {
    private static let now = Date()
    private static func link(_ state: String, ago: Double = 12 * 60) -> CloudLink {
        CloudLink(state: state, detail: "", canReconnect: state == "detached", since: now.timeIntervalSince1970 * 1000 - ago * 1000)
    }
    private static let screen = """
    ● I pushed the branch and opened the PR.

      ⎿  https://github.com/acme/shop/pull/412

    ● Waiting on CI. Test results so far:
      ✔ server  1,204 passed
      ✔ shared  88 passed
      … mac     running

    ✻ Churned for 4m 12s
    """
    private static let huge = (0..<5000).map { "line \($0) " + String(repeating: "wide ", count: 60) }.joined(separator: "\n")
    private static let empty = "No messages yet. Write to Fix flaky checkout test below."

    private var mode: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-cloudLinkFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "cached"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                chat.padding(16)
            }
            .background(Theme.bg)
            .navigationTitle("Fix flaky checkout test").navigationBarTitleDisplayMode(.inline)
        }
    }

    @ViewBuilder private var chat: some View {
        switch mode {
        case "before": Text(Self.empty).font(Theme.text(.callout)).foregroundStyle(Theme.text2).padding(.top, 40)
        case "reconnecting": CloudLinkChatView(link: Self.link("reconnecting"), screen: Self.screen, emptyText: Self.empty, now: Self.now)
        case "paused": CloudLinkChatView(link: Self.link("paused", ago: 2 * 3600), screen: Self.screen, emptyText: Self.empty, now: Self.now)
        case "none": CloudLinkChatView(link: Self.link("detached"), screen: nil, emptyText: Self.empty, now: Self.now)
        case "old": CloudLinkChatView(link: Self.link("deleted", ago: 3 * 86_400 + 600), screen: Self.screen, emptyText: Self.empty, now: Self.now)
        case "huge": CloudLinkChatView(link: Self.link("detached"), screen: Self.huge, emptyText: Self.empty, now: Self.now)
        default: CloudLinkChatView(link: Self.link("detached"), screen: Self.screen, emptyText: Self.empty, now: Self.now)
        }
    }
}
#endif
