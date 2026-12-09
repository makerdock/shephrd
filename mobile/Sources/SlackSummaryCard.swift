import SwiftUI

/// The Overview's Slack section (the Mac's `SlackSummaryCard` at phone width), between Needs you and the standups:
/// "Slack · Since 9:00 PM yesterday" with a Refresh button, then one card listing the bug reports, feature requests and
/// asks for you, newest first: a Bug / Feature / Ask badge, the one-line summary, who asked, where and when. Tap a row
/// to open it in Slack (its permalink: the Slack app when installed, else Safari). **Long-press** a row for "Work on it
/// in <project>" (your first project in the bar by default, "Work on it in…" for another), Open in Slack and Dismiss.
/// A row being worked on shows its request's state and opens that project. Nothing to triage (or nothing read yet)
/// hides the whole section: no "all clear" filler. Still shown: Composio not set up (that's on the Mac), "Connect
/// Slack", and an error over the last good list. Read-only on Slack: Shephrd never posts, reacts or marks anything read.
struct SlackSummarySection: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.openURL) private var openURL
    /// `-slackFixture`: a fixed list in place of the store's (no server), and the projects its menu offers.
    var fixture: SlackSummary?
    var fixtureProjects: [Workspace]?

    private var summary: SlackSummary? { fixture ?? store.slackSummary }
    private var busy: Bool { store.loadingSlackSummary || summary?.refreshing == true }

    var body: some View {
        if let summary, summary.showsCard {
            // Aqua (the user's correction to the card header): one hairline card. Its first line is "Slack" with the
            // "N to triage" tag trailing (and Refresh); the window ("Since 9:00 PM yesterday") has its own second line
            // under the name, muted and never truncated.
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text("Slack").font(Theme.text(.title3, .bold)).tracking(-0.2).foregroundStyle(Theme.text)
                            .accessibilityAddTraits(.isHeader)
                        Spacer(minLength: 6)
                        if busy { ProgressView().controlSize(.mini).motionTransition(Motion.item) }
                        if !summary.items.isEmpty {
                            Pill(text: "\(summary.items.count) to triage", color: .secondary)
                                .contentTransition(.numericText())
                                .motionTransition(Motion.overlay)
                        }
                        Button("Refresh Slack", systemImage: "arrow.clockwise") {
                            Task { await store.loadSlackSummary(refresh: true) }
                        }
                        .labelStyle(.iconOnly)
                        .font(Theme.text(.subheadline, .semibold))
                        .foregroundStyle(busy ? Theme.text3 : Theme.accent)
                        .frame(width: 30, height: 30)
                        .overlay(Circle().strokeBorder(Theme.line, lineWidth: 1))
                        .disabled(busy)
                    }
                    if summary.isReady || summary.isError {
                        Text(summary.windowLabel()).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                content(summary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 8)
            .card(radius: Theme.Radius.card)
            .padding(.horizontal, Theme.Space.margin)
            // Loading → the list, a refresh's new rows, an error line: all through `Motion`.
            .motion(value: summary.items.map(\.id))
            .motion(value: busy)
            .motion(value: summary.error)
            .motionTransition(Motion.item)
        }
    }

    @ViewBuilder private func content(_ summary: SlackSummary) -> some View {
        if summary.needsComposio {
            note("Add a Composio API key on the Mac (Settings → Apps) to see the bugs, feature requests and asks for you from Slack here.")
                .padding(.vertical, 8)
        } else if summary.needsSlack {
            VStack(alignment: .leading, spacing: 10) {
                note("Connect Slack to see the bugs, feature requests and asks for you here. Shephrd only reads.")
                Button("Connect Slack") {
                    Task { if let url = await store.slackConnectLink() { openURL(url) } }
                }
                // Aqua: the primary action is an ink capsule.
                .buttonStyle(CapsuleButtonStyle())
            }
            .padding(.vertical, 8)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                if summary.isError, let error = summary.error {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .font(Theme.text(.footnote)).foregroundStyle(HomeTone.warning).lineLimit(2)
                        .padding(.vertical, 8)
                        .motionTransition(Motion.item)
                }
                ForEach(summary.items) { item in
                    SlackTriageRow(item: item, demoProjects: fixtureProjects)
                        .motionTransition(Motion.item)
                    if item.id != summary.items.last?.id { Divider().overlay(Theme.line) }
                }
                if let at = summary.generatedAt {
                    HStack(spacing: 4) {
                        Text("Updated")
                        Text(Date(timeIntervalSince1970: at / 1000), format: .relative(presentation: .named))
                        Spacer(minLength: 0)
                        if summary.source == "facts" { Text("By keyword") }
                    }
                    .font(Theme.text(.caption)).foregroundStyle(Theme.text3)
                    .padding(.vertical, 8)
                }
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(Theme.text(.subheadline)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
    }
}

/// One item: the kind badge, the summary, "who in #channel · 18m", and the request's state once it's being worked on.
/// Tap opens it in Slack; long-press opens the actions.
struct SlackTriageRow: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.openURL) private var openURL
    @AppStorage(ProjectOrder.key) private var order = ""
    let item: SlackTriageItem
    /// The fixture screen's projects: set, the actions do nothing (no server).
    var demoProjects: [Workspace]?
    @ScaledMetric(relativeTo: .caption2) private var badgeWidth = 74

    private var demo: Bool { demoProjects != nil }
    /// Your projects in the bar's order: the first is where "Work on it" goes unless you pick another.
    private var projects: [Workspace] { demoProjects ?? ProjectOrder.sorted(store.workspaces, saved: ProjectOrder.decode(order)) }

    var body: some View {
        Button {
            if let url = item.url { openURL(url) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                SlackKindBadge(item: item)
                    .frame(width: badgeWidth, alignment: .leading)
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.summary)
                        .font(Theme.text(.subheadline)).foregroundStyle(Theme.text)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)
                    HStack(spacing: 4) {
                        Text(item.whoAndWhere).lineLimit(1)
                        Text("·")
                        Text(Date(timeIntervalSince1970: item.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                            .monospacedDigit()
                    }
                    .font(Theme.text(.caption)).foregroundStyle(Theme.text3)
                    if let work = item.work {
                        Label([work.statusLabel, work.sessionLabel].compactMap { $0 }.joined(separator: " · "),
                              systemImage: work.isFinished ? "checkmark.circle" : "arrow.triangle.branch")
                            .font(Theme.text(.caption, .semibold))
                            .foregroundStyle(work.isFinished ? Theme.done : Theme.accent)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu { menu }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(item.accessibilityText)
        .accessibilityHint(item.url == nil ? "Long-press for actions" : "Opens in Slack. Long-press for actions.")
        .accessibilityAction(named: "Dismiss") { dismiss() }
    }

    @ViewBuilder private var menu: some View {
        if let work = item.work {
            Button("Open request", systemImage: "arrow.up.forward.square") { if !demo { store.openSlackWork(work) } }
        } else if let target = projects.first {
            Button("Work on it in \(target.displayName)", systemImage: "hammer") { work(in: target) }
            if projects.count > 1 {
                Menu("Work on it in…", systemImage: "folder") {
                    ForEach(projects.dropFirst()) { ws in
                        Button(ws.displayName) { work(in: ws) }
                    }
                }
            }
        }
        Divider()
        Button("Open in Slack", systemImage: "arrow.up.right.square") { if let url = item.url { openURL(url) } }
            .disabled(item.url == nil)
        Button("Dismiss", systemImage: "xmark", role: .destructive) { dismiss() }
    }

    private func work(in ws: Workspace) {
        guard !demo else { return }
        Task { await store.workOnSlackItem(item, workspaceId: ws.id) }
    }

    private func dismiss() {
        guard !demo else { return }
        Task { await store.dismissSlackItem(item) }
    }
}

/// "Bug" (red), "Feature" (purple), "Ask" (accent).
struct SlackKindBadge: View {
    let item: SlackTriageItem

    private var tint: Color {
        switch item.kind {
        case "bug": Theme.destructive
        case "feature": Theme.review
        default: Theme.accent
        }
    }

    var body: some View {
        Text(item.kindLabel)
            .font(Theme.text(.caption2, .bold))
            .foregroundStyle(tint)
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(tint.opacity(0.15), in: Capsule())
            .accessibilityHidden(true)
    }
}
