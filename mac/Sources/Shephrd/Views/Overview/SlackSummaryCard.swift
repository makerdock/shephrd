import AppKit
import SwiftUI

/// The Overview's Slack card, the first tile of the Updates masonry grid: a **triage list** of the bug reports, feature
/// requests and asks for you in your Slack since the window's start ("Since 9:00 PM yesterday": the earlier of midnight
/// and 12 hours ago), newest first. Each row: a Bug / Feature / Ask badge, the one-line summary, who asked, where and
/// when. Clicking a row opens it in Slack; right-click (or the row's ⋯ button) gives "Work on it in <Workspace>"
/// (the open Workspace by default, "Work on it in…" for another), Open in Slack and Dismiss. A row being worked on
/// shows the request's state ("In progress · <Session>") and opens it.
/// The Overview leaves the card out when there's nothing to triage (`SlackSummary.showsCard`): no "all clear" filler.
/// The states it still shows: not set up (no Composio key: Settings → Apps), "Connect Slack", and an error over the
/// last good list.
///
/// Aqua redesign: the same hairline card as the standups. First line: "Slack" and, at the trailing edge, a grey
/// "N to triage" tag (grey, not aqua: it is a list to sort, not a card waiting on you) with the refresh button. Second
/// line, directly under the name: the window ("Since 9:00 PM yesterday"), muted, never truncated.
struct SlackSummaryCard: View {
    @Environment(AppStore.self) private var store
    var summary: SlackSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            content
            footer
        }
        .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .folioCard()
        .motion(Motion.standard, value: summary.items.map(\.id))
        .motion(Motion.standard, value: summary.state)
    }

    private var busy: Bool { store.loadingSlackSummary || summary.refreshing }

    private var header: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Slack").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .accessibilityAddTraits(.isHeader)
                if summary.isReady || summary.isError {
                    Text(summary.windowLabel()).font(Theme.font(12)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                if !summary.items.isEmpty {
                    FolioTag("\(summary.items.count) to triage")
                        .contentTransition(.numericText())
                        .motionTransition(Motion.item)
                }
                if busy { Spinner(size: 11).motionTransition(Motion.item) }
                Button { Task { await store.loadSlackSummary(refresh: true) } } label: {
                    HoverWrap { hovering in
                        Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .medium))
                            .foregroundStyle(hovering ? Theme.textStrong : Theme.icon)
                            .frame(width: 22, height: 22).contentShape(Rectangle())
                            .motion(Motion.quick, value: hovering)
                    }
                }
                .buttonStyle(.plain)
                .disabled(busy)
                .help("Read Slack again")
                .accessibilityLabel("Refresh Slack")
            }
            .padding(.top, 2)
            .motion(Motion.standard, value: busy)
        }
    }

    @ViewBuilder private var content: some View {
        if summary.needsComposio {
            message("Add a Composio API key in Settings → Apps to see the bugs, feature requests and asks for you from Slack here.") {
                SettingsLink { Text("Open Settings") }.buttonStyle(FolioButtonStyle())
            }
        } else if summary.needsSlack {
            message("Connect Slack to see the bugs, feature requests and asks for you here. Shephrd only reads.") {
                Button("Connect Slack") { Task { await store.connectSlack() } }
                    .buttonStyle(FolioButtonStyle(kind: .ink))
            }
        } else {
            if summary.isError, let error = summary.error {
                Label(error, systemImage: "exclamationmark.triangle")
                    .font(Theme.font(12)).foregroundStyle(Theme.warning).lineLimit(2)
                    .motionTransition(Motion.item)
            }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(summary.items) { item in SlackTriageRow(item: item).motionTransition(Motion.item) }
            }
        }
    }

    private func message<Action: View>(_ text: String, @ViewBuilder action: () -> Action) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(text).font(Theme.font(14)).foregroundStyle(Theme.text).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
            action()
        }
    }

    @ViewBuilder private var footer: some View {
        if let at = summary.generatedAt, summary.isReady || summary.isError {
            HStack(spacing: 6) {
                Text("Updated \(Fmt.agoLong(at))").font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                Spacer(minLength: 0)
                if summary.source == "facts", !summary.items.isEmpty {
                    Text("By keyword").font(Theme.font(11)).foregroundStyle(Theme.textFaint)
                        .help("The triage model didn't answer; these were picked by keywords and are the messages' own words")
                }
            }
        }
    }
}

/// One item: the kind badge, the summary, "who in #channel · 18m", and its request's state once it's being worked on.
/// Click opens it in Slack; the context menu (and the ⋯ button on hover) holds the actions (`SlackTriageMenu`).
struct SlackTriageRow: View {
    @Environment(AppStore.self) private var store
    var item: SlackTriageItem

    var body: some View {
        HoverWrap { hovering in
            HStack(alignment: .top, spacing: 8) {
                SlackKindBadge(item: item)
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.summary)
                        .font(Theme.font(14)).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    // (Was an HStack of pieces, which cut "who in #channel" short; one Text now, so it wraps instead.)
                    Text(verbatim: "\(item.whoAndWhere) · \(Fmt.ago(item.at))" + (item.messages > 1 ? " · \(item.messages) messages" : ""))
                        .monospacedDigit()
                        .fixedSize(horizontal: false, vertical: true)
                    .font(Theme.font(12)).foregroundStyle(Theme.text)
                    if let work = item.work { SlackWorkChip(work: work) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Menu {
                    SlackTriageMenu(item: item)
                } label: {
                    Image(systemName: "ellipsis").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.icon)
                        .frame(width: 20, height: 18).contentShape(Rectangle())
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                .opacity(hovering ? 1 : 0)
                .motion(Motion.quick, value: hovering)
                .help("Work on it, open in Slack or dismiss")
                .accessibilityLabel("Actions")
            }
            .padding(.vertical, 6).padding(.horizontal, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hovering ? Theme.ink2 : .clear))
            .motion(Motion.quick, value: hovering)
            .contentShape(Rectangle())
            .onTapGesture { store.openInSlack(item) }
        }
        .padding(.horizontal, -6)
        .contextMenu { SlackTriageMenu(item: item) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(item.accessibilityText)
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(item.url == nil ? "" : "Opens in Slack. More actions in the context menu.")
        .accessibilityAction { store.openInSlack(item) }
        .accessibilityAction(named: "Dismiss") { Task { await store.dismissSlackItem(item) } }
    }
}

/// The row's actions: "Work on it in <default Workspace>" and "Work on it in…" (the other Workspaces), or, once sent,
/// "Open request"; then Open in Slack and Dismiss.
struct SlackTriageMenu: View {
    @Environment(AppStore.self) private var store
    var item: SlackTriageItem

    var body: some View {
        if let work = item.work {
            Button("Open request", systemImage: "arrow.up.forward.square") { store.openSlackWork(work) }
        } else if let target = store.slackDefaultWorkspace {
            Button("Work on it in \(target.name)", systemImage: "hammer") {
                Task { await store.workOnSlackItem(item, in: target) }
            }
            let others = store.activeWorkspaces.filter { $0.id != target.id }
            if !others.isEmpty {
                Menu("Work on it in…") {
                    ForEach(others) { ws in
                        Button(ws.name) { Task { await store.workOnSlackItem(item, in: ws) } }
                    }
                }
            }
        }
        Divider()
        Button("Open in Slack", systemImage: "arrow.up.right.square") { store.openInSlack(item) }
            .disabled(item.url == nil)
        Button("Dismiss", systemImage: "xmark") { Task { await store.dismissSlackItem(item) } }
    }
}

/// "Bug" (red), "Feature" (purple), "Ask" (blue).
/// Aqua redesign: the kind is a coloured word only (a status colour used small), with no tinted capsule behind it.
struct SlackKindBadge: View {
    var item: SlackTriageItem

    private var tint: Color {
        switch item.kind {
        case "bug": Theme.destructive
        case "feature": Theme.merged
        default: Theme.accent
        }
    }

    var body: some View {
        Text(item.kindLabel)
            .font(Theme.font(12, .semibold)).foregroundStyle(tint)
            .frame(width: 52, alignment: .leading)
            .padding(.top, 2)
    }
}

/// "In progress · Fix Android signing": the request "Work on it" opened. Click opens it (its Session, else the
/// Workspace agent's chat).
struct SlackWorkChip: View {
    @Environment(AppStore.self) private var store
    var work: SlackTriageWork

    var body: some View {
        Button { store.openSlackWork(work) } label: {
            HStack(spacing: 4) {
                Image(systemName: work.isFinished ? "checkmark.circle" : "arrow.triangle.branch").accessibilityHidden(true)
                Text([work.statusLabel, work.sessionLabel].compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
                Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).accessibilityHidden(true)
            }
            .font(Theme.font(12, .medium)).foregroundStyle(work.isFinished ? Theme.ok : Theme.accent)
        }
        .buttonStyle(.plain)
        .help("Open the request")
    }
}
