import AppKit
import SwiftUI

/// The Overview's Slack card, the first tile of the Updates masonry grid: what happened in your Slack since the window's
/// start ("Since 9:00 PM yesterday": the earlier of midnight and 12 hours ago), one block per conversation, newest
/// activity first, each line who + gist + time. Clicking a line opens it in Slack (its permalink). The header's
/// Refresh reads Slack again (the server allows one read a minute); the footer says when it was last read.
/// States: loading (first read), not set up (no Composio key: Settings → Apps), "Connect Slack", empty, and an error
/// over the last good summary.
struct SlackSummaryCard: View {
    @Environment(AppStore.self) private var store
    var summary: SlackSummary?

    /// Lines shown per conversation before "N more".
    static let linesPerGroup = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            content
            footer
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
    }

    private var busy: Bool { store.loadingSlackSummary || summary?.refreshing == true }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: "bubble.left.and.bubble.right")
                .font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                .frame(width: 18, height: 18)
                .accessibilityHidden(true)
            Text("Slack").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
            if let summary, summary.isReady || summary.isError {
                Text(summary.windowLabel()).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1)
            }
            Spacer(minLength: 0)
            if busy { Spinner(size: 11) }
            Button { Task { await store.loadSlackSummary(refresh: true) } } label: {
                Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon)
                    .frame(width: 22, height: 22).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .help("Read Slack again")
            .accessibilityLabel("Refresh the Slack summary")
        }
    }

    @ViewBuilder private var content: some View {
        if let summary {
            if summary.needsComposio {
                message("Add a Composio API key in Settings → Apps to see your Slack here.") {
                    SettingsLink { Text("Open Settings") }.buttonStyle(QuietButtonStyle(size: 12, horizontal: 10, vertical: 5))
                }
            } else if summary.needsSlack {
                message("Connect Slack to see your DMs, mentions and busy channels here. Shephrd only reads.") {
                    Button("Connect Slack") { Task { await store.connectSlack() } }
                        .buttonStyle(QuietButtonStyle(size: 12, horizontal: 10, vertical: 5))
                }
            } else {
                if summary.isError, let error = summary.error {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(Theme.font(11.5)).foregroundStyle(Theme.warning).lineLimit(2)
                }
                if summary.groups.isEmpty {
                    Text(summary.generatedAt == nil ? "Reading Slack…" : "Nothing new in your DMs, mentions or threads.")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                } else {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(summary.groups) { g in SlackSummaryGroupView(group: g, limit: Self.linesPerGroup) }
                    }
                }
            }
        } else {
            Text(busy ? "Reading Slack…" : "Slack isn't loaded yet.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
        }
    }

    private func message<Action: View>(_ text: String, @ViewBuilder action: () -> Action) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            action()
        }
    }

    @ViewBuilder private var footer: some View {
        if let summary, let at = summary.generatedAt, summary.isReady || summary.isError {
            HStack(spacing: 6) {
                Text("Updated \(Fmt.agoLong(at))").font(Theme.font(10.5)).foregroundStyle(Theme.textFaint)
                Spacer(minLength: 0)
                if summary.source == "facts", !summary.groups.isEmpty {
                    Text("From messages").font(Theme.font(10.5)).foregroundStyle(Theme.textFaint)
                        .help("The summary model didn't answer; these are the messages' own first lines")
                }
            }
        }
    }
}

/// One conversation on the Slack card: its name (with a DM / channel symbol and "@you" when it mentions you) over
/// its lines, newest first.
struct SlackSummaryGroupView: View {
    var group: SlackSummaryGroup
    var limit: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                Image(systemName: group.symbol).font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Theme.textFaint)
                    .accessibilityHidden(true)
                Text(group.channel).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                if group.mentionsYou {
                    Pill(text: "@you", fill: Theme.accent.opacity(0.15), color: Theme.accent, size: 10).fixedSize()
                }
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
            // In a DM every line is the other person's: the header already names them.
            ForEach(group.items.prefix(limit)) { item in SlackSummaryLine(item: item, showWho: group.kind != "dm") }
            if group.items.count > limit {
                Text("\(group.items.count - limit) more").font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
        }
    }
}

/// One line: who, the gist, and how long ago. Click opens the message in Slack.
struct SlackSummaryLine: View {
    var item: SlackSummaryItem
    var showWho = true

    var body: some View {
        Button {
            if let url = item.url { NSWorkspace.shared.open(url) }
        } label: {
            HoverWrap { hovering in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(showWho ? "\(Text(item.who).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong))  \(item.gist)" : "\(item.gist)")
                        .font(Theme.font(12.5)).foregroundStyle(Theme.textStrong.opacity(0.88))
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(Fmt.ago(item.at)).font(Theme.font(10.5)).foregroundStyle(Theme.textFaint).monospacedDigit()
                }
                .padding(.vertical, 2).padding(.horizontal, 4)
                .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(hovering && item.url != nil ? Theme.ink2 : .clear))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, -4)
        .disabled(item.url == nil)
        .help(item.url == nil ? "" : "Open in Slack")
        .accessibilityLabel("\(item.who): \(item.gist), \(Fmt.agoLong(item.at))")
        .accessibilityHint(item.url == nil ? "" : "Opens in Slack")
    }
}
