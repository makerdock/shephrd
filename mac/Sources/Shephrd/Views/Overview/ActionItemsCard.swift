import SwiftUI

/// The Overview's Action items card, next to the Slack card: the to-dos for you that Shephrd pulled out of your Granola
/// meetings and Wispr Flow dictation, newest first. Same hairline card and row as Slack's: first line "Action items" and,
/// at the trailing edge, a grey "N to do" tag with the refresh button; each row has a source glyph, the one-line summary,
/// "Pricing sync with Maya · 35m" and, once sent, the request's state. Right-click (or the row's ⋯ button): "Work on it
/// in <Workspace>", Dismiss. Left out when there are no items (`ActionItemsSummary.showsCard`); set-up lives in
/// Settings → Apps ("Meetings & dictation"). Read-only on both apps.
struct ActionItemsCard: View {
    @Environment(AppStore.self) private var store
    var summary: ActionItemsSummary

    private var busy: Bool { store.loadingActionItems || summary.refreshing }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            if let error = summary.errors.first {
                Label(error, systemImage: "exclamationmark.triangle")
                    .font(Theme.font(12)).foregroundStyle(Theme.warning).lineLimit(2)
                    .motionTransition(Motion.item)
            }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(summary.items) { item in ActionItemRow(item: item).motionTransition(Motion.item) }
            }
        }
        .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .folioCard()
        .motion(Motion.standard, value: summary.items.map(\.id))
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Action items").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .accessibilityAddTraits(.isHeader)
                Text("From Granola and Wispr Flow").font(Theme.font(12)).foregroundStyle(Theme.text)
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                FolioTag("\(summary.items.count) to do")
                    .contentTransition(.numericText())
                    .motionTransition(Motion.item)
                if busy { Spinner(size: 11).motionTransition(Motion.item) }
                Button { Task { await store.loadActionItems(refresh: true) } } label: {
                    HoverWrap { hovering in
                        Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .medium))
                            .foregroundStyle(hovering ? Theme.textStrong : Theme.icon)
                            .frame(width: 22, height: 22).contentShape(Rectangle())
                            .motion(Motion.quick, value: hovering)
                    }
                }
                .buttonStyle(.plain)
                .disabled(busy)
                .help("Read Granola again")
                .accessibilityLabel("Refresh action items")
            }
            .padding(.top, 2)
            .motion(Motion.standard, value: busy)
        }
    }
}

// Here, not in Models/ActionItems.swift: `Fmt` is Mac only, and the iPhone app compiles that file.
extension ActionItem {
    /// "Pricing sync with Maya · 35m", "Dictation · 1h".
    var detail: String { "\(title) · \(Fmt.ago(at))" }
    var accessibilityText: String {
        var parts = ["\(sourceLabel): \(summary)", detail]
        if let work { parts.append(work.statusLabel) }
        return parts.joined(separator: ", ")
    }
}

/// One item: the source glyph, the summary, "title · 35m", and its request's state once it's being worked on.
struct ActionItemRow: View {
    @Environment(AppStore.self) private var store
    var item: ActionItem

    var body: some View {
        HoverWrap { hovering in
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: item.sourceSymbol)
                    .font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.icon)
                    .frame(width: 20, alignment: .leading).padding(.top, 2)
                    .help(item.sourceLabel)
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.summary)
                        .font(Theme.font(14)).foregroundStyle(Theme.textStrong)
                        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: item.detail).monospacedDigit()
                        .fixedSize(horizontal: false, vertical: true)
                        .font(Theme.font(12)).foregroundStyle(Theme.text)
                    if let work = item.work { ActionItemWorkChip(work: work) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Menu {
                    ActionItemMenu(item: item)
                } label: {
                    Image(systemName: "ellipsis").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.icon)
                        .frame(width: 20, height: 18).contentShape(Rectangle())
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                .opacity(hovering ? 1 : 0)
                .motion(Motion.quick, value: hovering)
                .help("Work on it or dismiss")
                .accessibilityLabel("Actions")
            }
            .padding(.vertical, 6).padding(.horizontal, 6)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(hovering ? Theme.ink2 : .clear))
            .motion(Motion.quick, value: hovering)
            .contentShape(Rectangle())
        }
        .padding(.horizontal, -6)
        .contextMenu { ActionItemMenu(item: item) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(item.accessibilityText)
        .accessibilityHint("More actions in the context menu.")
        .accessibilityAction(named: "Dismiss") { Task { await store.dismissActionItem(item) } }
    }
}

struct ActionItemMenu: View {
    @Environment(AppStore.self) private var store
    var item: ActionItem

    var body: some View {
        if let work = item.work {
            Button("Open request", systemImage: "arrow.up.forward.square") { store.openActionItemWork(work) }
        } else if let target = store.slackDefaultWorkspace {
            Button("Work on it in \(target.name)", systemImage: "hammer") {
                Task { await store.workOnActionItem(item, in: target) }
            }
            let others = store.activeWorkspaces.filter { $0.id != target.id }
            if !others.isEmpty {
                Menu("Work on it in…") {
                    ForEach(others) { ws in
                        Button(ws.name) { Task { await store.workOnActionItem(item, in: ws) } }
                    }
                }
            }
        }
        Divider()
        Button("Dismiss", systemImage: "xmark") { Task { await store.dismissActionItem(item) } }
    }
}

struct ActionItemWorkChip: View {
    @Environment(AppStore.self) private var store
    var work: ActionItemWork

    var body: some View {
        Button { store.openActionItemWork(work) } label: {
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

/// Settings → Apps → "Meetings & dictation": where Granola's key comes from and the Wispr reader's switch.
struct ActionItemSourcesSettings: View {
    @Environment(AppStore.self) private var store
    @State private var wispr = UserDefaults.standard.bool(forKey: WisprReader.enabledKey)

    private var granola: ActionItemSourceStatus? { store.actionItems?.status("granola") }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Granola").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text(granolaLine).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 6) {
                Toggle(isOn: $wispr) {
                    Text("Read Wispr Flow dictation on this Mac").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                }
                .toggleStyle(.switch)
                .disabled(store.isRemote)
                .onChange(of: wispr) { _, on in store.setWisprReader(on) }
                Text(wisprLine).font(Theme.font(12)).foregroundStyle(store.wisprReaderState == nil ? Theme.text : Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var granolaLine: String {
        switch granola?.state {
        case "ready": "Connected. Shephrd reads your meeting notes through Granola's API and keeps only your to-dos."
        case "error": granola?.error ?? "The last read failed."
        default: "Not connected. Ask the Workspace agent to set GRANOLA_API_KEY (a personal key from Granola → Connect → API keys); it asks you for it securely."
        }
    }

    private var wisprLine: String {
        if store.isRemote { return "Dictation stays on this Mac, so only This Mac's own server can read it, not \(store.serverName). Switch to This Mac to change this." }
        return store.wisprReaderState
            ?? "Off by default. Wispr has no API for dictation history, so Shephrd reads Wispr's local data read-only, sends new dictation to the Shephrd server on this Mac to find your to-dos, and keeps only those. Needs Wispr to store history locally."
    }
}
