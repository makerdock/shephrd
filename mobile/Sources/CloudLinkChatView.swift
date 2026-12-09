import SwiftUI

/// A cloud Session's chat while its tab is not attached to its box (`CloudSessionInfo.link`): a quiet banner saying so
/// (what happened, that this is the last update, read-only), then the last screen the Mac's server kept from while it
/// was attached, or an honest "nothing kept". Words come from `CloudLinkNotice`, shared with the Mac.
struct CloudLinkChatView: View {
    var link: CloudLink
    /// The server's cached screen (`MobileStore.terminals`), nil or blank when none was kept.
    var screen: String?
    var now = Date()

    var body: some View {
        let kept = (screen ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : screen
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: link.state == "reconnecting" ? "arrow.triangle.2.circlepath" : "icloud.slash")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(link.state == "detached" ? Theme.needs : Theme.text2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(CloudLinkNotice.title(link)).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text)
                    Text(CloudLinkNotice.subtitle(link, hasCache: kept != nil, now: now)).font(.footnote).foregroundStyle(Theme.text2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .card(radius: Theme.Radius.group)
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.group, style: .continuous)
                .stroke(link.state == "detached" ? Theme.needs.opacity(0.5) : .clear, lineWidth: 1))
            .accessibilityElement(children: .combine)

            if let kept {
                // The newest lines, scrolling sideways: a screen is as wide as the box's terminal was.
                ScrollView(.horizontal) {
                    Text(CloudLinkNotice.tail(kept, lines: 40)).font(.caption.monospaced()).foregroundStyle(Theme.text2)
                        .textSelection(.enabled).fixedSize(horizontal: true, vertical: true).padding(12)
                }
                .scrollIndicators(.hidden)
                .frame(maxWidth: .infinity, alignment: .leading).card()
                .accessibilityLabel("Last update before it disconnected")
            }
        }
    }
}

#if DEBUG
/// `-cloudLinkFixture [before|cached|reconnecting|paused|none|old|huge]`: a dropped cloud Session's chat on made-up data,
/// no server, for screenshots. `before` is today's blank chat; `none`, `old` and `huge` are the worst cases.
struct CloudLinkFixtureScreen: View {
    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let mode = args.firstIndex(of: "-cloudLinkFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "cached"
        let now = Date()
        let ms = now.timeIntervalSince1970 * 1000
        func link(_ state: String, ago: Double = 12 * 60) -> CloudLink {
            CloudLink(state: state, detail: "", canReconnect: state == "detached", since: ms - ago * 1000)
        }
        let screen = """
        ● I pushed the branch and opened the PR.

          ⎿  https://github.com/acme/shop/pull/412

        ● Waiting on CI. Test results so far:
          ✔ server  1,204 passed
          ✔ shared  88 passed
          … mac     running

        ✻ Churned for 4m 12s
        """
        let huge = (0..<5000).map { "line \($0) " + String(repeating: "wide ", count: 60) }.joined(separator: "\n")
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    switch mode {
                    case "before":
                        Text("No messages yet. Write to Fix flaky checkout test below.").font(.callout).foregroundStyle(Theme.text2).padding(.top, 40)
                    case "reconnecting": CloudLinkChatView(link: link("reconnecting"), screen: screen, now: now)
                    case "paused": CloudLinkChatView(link: link("paused", ago: 2 * 3600), screen: screen, now: now)
                    case "none": CloudLinkChatView(link: link("detached"), screen: nil, now: now)
                    case "old": CloudLinkChatView(link: link("deleted", ago: 3 * 86_400 + 600), screen: screen, now: now)
                    case "huge": CloudLinkChatView(link: link("detached"), screen: huge, now: now)
                    default: CloudLinkChatView(link: link("detached"), screen: screen, now: now)
                    }
                }
                .padding(16)
            }
            .background(Theme.bg)
            .navigationTitle("Fix flaky checkout test").navigationBarTitleDisplayMode(.inline)
        }
    }
}
#endif
