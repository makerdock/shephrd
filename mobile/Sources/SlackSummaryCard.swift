import SwiftUI

/// The Overview's Slack section (the Mac's `SlackSummaryCard` at phone width), between Needs you and the standups:
/// "Slack · Since 9:00 PM yesterday" with a Refresh button, then one card of your conversations, newest activity
/// first, each line who + gist + how long ago. Tap a line to open it in Slack (its permalink: the Slack app when
/// installed, else Safari). Covers loading, Composio not set up (that's on the Mac), "Connect Slack", nothing new,
/// and an error over the last good summary. Read-only: Shephrd never posts, reacts or marks anything read.
struct SlackSummarySection: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.openURL) private var openURL
    /// `-slackFixture`: a fixed summary in place of the store's (no server).
    var fixture: SlackSummary?

    private var summary: SlackSummary? { fixture ?? store.slackSummary }
    private var busy: Bool { store.loadingSlackSummary || summary?.refreshing == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                SectionHeader(title: "Slack")
                if let summary, summary.isReady || summary.isError {
                    Text(summary.windowLabel()).font(.subheadline).foregroundStyle(Theme.text3).lineLimit(1)
                }
                Spacer()
                if busy { ProgressView().controlSize(.mini) }
                Button("Refresh Slack", systemImage: "arrow.clockwise") {
                    Task { await store.loadSlackSummary(refresh: true) }
                }
                .labelStyle(.iconOnly)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.accent)
                .disabled(busy)
            }
            content
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card(radius: Theme.Radius.group)
        }
        .padding(.horizontal, Theme.Space.margin)
    }

    @ViewBuilder private var content: some View {
        if let summary {
            if summary.needsComposio {
                note("Add a Composio API key on the Mac (Settings → Apps) to see your Slack here.")
            } else if summary.needsSlack {
                VStack(alignment: .leading, spacing: 10) {
                    note("Connect Slack to see your DMs, mentions and busy channels here. Shephrd only reads.")
                    Button("Connect Slack") {
                        Task { if let url = await store.slackConnectLink() { openURL(url) } }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Theme.accent)
                    .foregroundStyle(Theme.onAccent)
                }
            } else {
                VStack(alignment: .leading, spacing: 14) {
                    if summary.isError, let error = summary.error {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(.footnote).foregroundStyle(Theme.needs).lineLimit(2)
                    }
                    if summary.groups.isEmpty {
                        note(summary.generatedAt == nil ? "Reading Slack…" : "Nothing new in your DMs, mentions or threads.")
                    } else {
                        ForEach(summary.groups) { g in SlackGroupView(group: g) }
                    }
                    if let at = summary.generatedAt {
                        HStack(spacing: 4) {
                            Text("Updated")
                            Text(Date(timeIntervalSince1970: at / 1000), format: .relative(presentation: .named))
                            Spacer(minLength: 0)
                            if summary.source == "facts", !summary.groups.isEmpty { Text("From messages") }
                        }
                        .font(.caption).foregroundStyle(Theme.text3)
                    }
                }
            }
        } else {
            note(busy ? "Reading Slack…" : "Slack isn't loaded yet.")
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.subheadline).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
    }
}

/// One conversation: its name (DM / channel symbol, "@you" when it mentions you) over its lines, newest first.
struct SlackGroupView: View {
    let group: SlackSummaryGroup
    /// Lines shown before "N more".
    static let limit = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: group.symbol).font(.caption2.weight(.semibold)).foregroundStyle(Theme.text3)
                    .accessibilityHidden(true)
                Text(group.channel).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text2).lineLimit(1)
                if group.mentionsYou {
                    Text("@you").font(.caption2.weight(.semibold)).foregroundStyle(Theme.accent)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Theme.accentSoft, in: Capsule())
                }
            }
            .accessibilityElement(children: .combine)
            ForEach(group.items.prefix(Self.limit)) { item in
                // In a DM every line is the other person's: the header already names them.
                SlackLine(item: item, showWho: group.kind != "dm")
            }
            if group.items.count > Self.limit {
                Text("\(group.items.count - Self.limit) more").font(.caption).foregroundStyle(Theme.text3)
            }
        }
    }
}

/// One line: who, the gist and how long ago. Tap opens the message in Slack.
struct SlackLine: View {
    let item: SlackSummaryItem
    var showWho = true
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            if let url = item.url { openURL(url) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(showWho ? "\(Text(item.who).fontWeight(.semibold))  \(item.gist)" : "\(item.gist)")
                    .font(.subheadline).foregroundStyle(Theme.text)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(Date(timeIntervalSince1970: item.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    .font(.caption).foregroundStyle(Theme.text3).monospacedDigit()
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(item.url == nil)
        .accessibilityLabel("\(item.who): \(item.gist)")
        .accessibilityHint(item.url == nil ? "" : "Opens in Slack")
    }
}
