import SwiftUI

/// The strip at the top of a cloud Session's chat while its tab is not attached to its box: what happened, and that
/// what is shown below is the last update, read-only. Quiet by design (no modal, no motion: nothing here changes
/// faster than a person reads it); the amber rule only on `detached`, the one state that is waiting for you.
struct CloudLinkBanner: View {
    var link: CloudLink
    var hasCache: Bool
    var now = Date()

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: link.state == "reconnecting" ? "arrow.triangle.2.circlepath" : "icloud.slash")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(link.state == "detached" ? Theme.warning : Theme.text)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(CloudLinkNotice.title(link)).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                Text(CloudLinkNotice.subtitle(link, hasCache: hasCache, now: now)).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: 620, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(link.state == "detached" ? Theme.warning.opacity(0.5) : Theme.line))
        .accessibilityElement(children: .combine)
        .help(link.detail)
    }
}

/// A cloud Session's chat while disconnected: the banner, then the last screen it had (or an honest "nothing kept").
struct CloudLinkChat: View {
    var link: CloudLink
    /// The server's cached screen (`store.terminals[paneId]`), nil or empty when none was kept.
    var screen: String?
    var now = Date()

    var body: some View {
        let kept = (screen ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : screen
        VStack(alignment: .leading, spacing: 10) {
            CloudLinkBanner(link: link, hasCache: kept != nil, now: now)
            if let kept {
                // Selectable, scrolls sideways: a screen is as wide as the box's terminal was.
                TerminalBlock(text: CloudLinkNotice.tail(kept, lines: 60))
                    .frame(maxWidth: 620)
                    .opacity(0.9)
                    .accessibilityLabel("Last update before it disconnected")
            }
        }
    }
}
