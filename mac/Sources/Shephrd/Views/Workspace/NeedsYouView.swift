import AppKit
import SwiftUI

/// "Needs you": the top of the Workspace agent tab's right column. One dark rounded card at a time from
/// `GET /workspaces/:id/attention` (live via `attention` events): header with "1/N", ↑/↓ paging, a ⋯ menu and ×;
/// title, age, the two-line headline (click to reply); a nested PR card; the collapsed Details and a "⚠ Check" line
/// (CardDetails.swift); footer actions (split Dismiss, Merge / options / Open).
/// A delivered plan/ops/answer outcome (`item.delivery`) shows its own detail and decision buttons instead
/// (`OutcomeDetail`, `OutcomeActions` in OutcomeCard.swift).
struct NeedsYouView: View {
    @Environment(AppStore.self) private var store
    /// A Workspace's id, `IdeaCards.scope` for the idea cards (#90: Overview's Ideas group), or `Supervisor.id`.
    var workspaceId: String
    /// False where a header above already says "Needs you" and counts (the Workspace's right column): the card then
    /// shows only "1 of N" and its actions, not the title a second time.
    var titled = true

    init(workspace: Workspace, titled: Bool = true) { workspaceId = workspace.id; self.titled = titled }

    /// The paged card for a feed that isn't a Workspace's: `IdeaCards.scope`, `SystemCards.scope`, `Supervisor.id`.
    init(scope: String) { workspaceId = scope }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            stack
            // Cards an agent is fixing (RecoveryViews.swift): what it is on and for how long, nothing to press.
            if workspaceId != IdeaCards.scope && workspaceId != Supervisor.id { RecoveringRow(workspaceId: workspaceId) }
            // Snoozed cards (SnoozeViews.swift): a collapsed row under the stack. Not for the idea cards: the server
            // snoozes only a Workspace's cards.
            if workspaceId != IdeaCards.scope && workspaceId != Supervisor.id { SnoozedRow(workspaceId: workspaceId) }
            // Cards that cleared themselves (ClearedViews.swift): merged PRs, ended requests. History, nothing to do.
            if workspaceId != IdeaCards.scope && workspaceId != Supervisor.id { ClearedRow(workspaceId: workspaceId) }
        }
    }

    @ViewBuilder private var stack: some View {
        let items = store.attentionItems(workspaceId)
        if items.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle").font(.system(size: 12)).foregroundStyle(Theme.ok.opacity(0.8))
                Text("Nothing needs you").font(Theme.font(13)).foregroundStyle(Theme.text)
                Spacer()
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.ink1))
        } else {
            let index = min(store.currentAttentionIndex(workspaceId), items.count - 1)
            NeedsYouCard(item: items[index], index: index, count: items.count, titled: titled)
                .id(items[index].id)
        }
    }
}

struct NeedsYouCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    var index: Int
    var count: Int
    /// "Needs you" before the position; off when the section above already carries that title.
    var titled = true
    /// The inline merge confirm is showing (`MergeControl`): the footer drops Dismiss to make room.
    /// `--render-merge-confirm` starts it true.
    @State var mergeArmed = false
    /// `--render-outcome-cards`: open the outcome card's note field (Request changes / Retry) for the snapshot.
    var outcomeNoting: OutcomeDecisionKind? = nil
    /// ↑/↓ page the feed (`pageAttention`). Off where the card isn't one page of its feed: the idea page's own cards.
    var paging = true
    /// `--render-idea-cards`: an idea card's note field open, with this draft.
    var ideaNote: String? = nil
    /// `--render-card-fixtures`: start with Details open, for the snapshot.
    var detailsOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Rectangle().fill(Theme.lineFaint).frame(height: 1)
            VStack(alignment: .leading, spacing: 10) {
                Text(displayTitle).font(Theme.font(14.5, .semibold)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
                Text(Fmt.agoLong(item.at)).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                if let d = item.delivery { outcomeBadge(d) }
                if let prompt = item.prompt {
                    // A hook-captured prompt: its question or permission, answered here (PendingPromptView.swift).
                    PendingPromptView(prompt: prompt)
                } else if let secret = item.secret {
                    // An agent's `request_secret`: a secure paste field; the value goes straight into the env file.
                    SecretRequestView(request: secret).id(secret.id)
                } else if let sp = item.screenPrompt {
                    // An agent stuck on a terminal prompt read off its screen: its options, or its screen and a reply
                    // box (ScreenPromptView.swift). A new prompt is a new view, so nothing typed carries over.
                    ScreenPromptView(item: item, prompt: sp).id(sp.id)
                } else if let group = item.group, group.count > 1 {
                    AnswerGroupList(item: item, entries: group)
                } else if !headline.isEmpty {
                    // Two short plain lines (the server's `headline`); the long summary is under Details.
                    // An idea card's headline opens its idea (there is no Workspace agent to reply to).
                    Button { if item.isIdeaCard { store.openIdeaCard(item) } else { store.startReply(to: item) } } label: {
                        Text(headline).font(Theme.font(13)).foregroundStyle(Theme.text).lineSpacing(3)
                            .multilineTextAlignment(.leading)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .help(item.isIdeaCard ? "Open the idea" : "Reply to this in the Workspace agent's chat")
                }
                if item.group == nil, let refs = item.chat?.refs, !refs.isEmpty { ChatRefChips(refs: refs) }
                if let pr = item.pr { PRMiniCard(pr: pr) }
                // What an agent did about this card's failed action, and what is left for you (RecoveryViews.swift).
                if let r = item.recovery { RecoveryBlock(recovery: r) }
                if let media = item.media, !media.isEmpty { CardMediaView(media: media) }
                if let d = item.delivery { OutcomeDetail(delivery: d) }
                if showsShortText {
                    CardDetailsDisclosure(item: item, open: detailsOpen)
                    if let check = item.check, !check.isEmpty { CardCheckLine(text: check) }
                }
                if item.isIdeaCard && item.screenPrompt == nil {
                    // An idea checklist card (#90): its choices go to `/api/ideas/:id/answer`, Redirect / Request
                    // changes open a note field (IdeaCardViews.swift).
                    IdeaCardChoices(item: item, kindLabel: kindLabel, noting: ideaNote != nil, note: ideaNote ?? "")
                } else if item.prompt == nil, item.screenPrompt == nil, !item.options.isEmpty && (item.kind == .approval || item.kind == .blocked) {
                    options
                }
            }
            .padding(14)
            footer
        }
        .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Color(hex: 0x1E1E21)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
        // A notification click landed on this card (`AppStore.needsYouFocus`): outlined for a moment.
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.accent, lineWidth: 2).opacity(focused ? 1 : 0))
        .shadow(color: focused ? Theme.accent.opacity(0.45) : .black.opacity(0.25), radius: focused ? 14 : 10, y: 4)
        .animation(.easeOut(duration: 0.35), value: focused)
        // Its PR as GitHub has it now, each time the card comes into view and when the app comes to the front: a PR
        // merged elsewhere flips to "✓ Merged", a conflicting one to "Fix conflicts" (`GET /attention/pr-status`).
        .task(id: item.id) { if !snapshot { await store.refreshCardPr(item) } }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            guard !snapshot else { return }
            Task { await store.refreshCardPr(item, force: true) }
        }
    }

    private var focused: Bool { store.needsYouFocus?.cardId == item.id }

    /// A `blocked` item's title is "<tab name>: <question>": show the question, the tab goes in the header.
    /// An outcome card's title is "<Review plan|Needs you to act|…>: <Session>": the badge says the first half.
    private var displayTitle: String {
        // A hook-captured prompt: who is asking; the question itself is in the prompt block below.
        if let p = item.prompt {
            let name = item.orchestratorId.flatMap(store.orchestrator).map(\.displayName) ?? "A Session"
            return p.kind == .permission ? "\(name) needs your permission" : "\(name) is asking you"
        }
        // An agent's `request_secret`: who asks, and for which key.
        if let s = item.secret { return "\(s.who) needs \(s.name)" }
        // A terminal prompt: its question in plain words (who asks is in the prompt block below).
        if let sp = item.screenPrompt { return sp.question ?? "Waiting on something in its terminal" }
        // An idea card: "<idea>: <what>", so a list mixing ideas reads by idea.
        if item.isIdeaCard { return IdeaCards.displayTitle(item, ideaName: store.idea(of: item)?.name) }
        // A chat answer's title is the user's question as is.
        if item.delivery != nil, item.chat == nil, let r = item.title.range(of: ": ") { return String(item.title[r.upperBound...]) }
        return item.kind == .blocked ? store.question(of: item) : item.title
    }

    private var headline: String { item.cardHeadline }

    /// Details and the check line: not on a prompt, secret, screen-prompt or folded-answers card (they have their own body).
    private var showsShortText: Bool { item.prompt == nil && item.secret == nil && item.screenPrompt == nil && !(item.group.map { $0.count > 1 } ?? false) }

    /// The label over the card; "· New" when it came back from a snooze because something new happened on it.
    private var kindLabel: String { item.woke == true ? "\(baseKindLabel) · New" : baseKindLabel }

    private var baseKindLabel: String {
        if item.isIdeaCard { return "Idea · " + IdeaCards.itemLabel(item.ideaItem ?? "") }
        switch item.kind {
        case .approval:
            // A Session's decision (`report_to_workspace` with choices) names the Session.
            if item.isChatDecision, let o = item.orchestratorId.flatMap(store.orchestrator), !o.isWorkspaceAgent {
                return "\(o.displayName) asks you to decide"
            }
            return item.isChatDecision ? "Workspace agent asks you to decide" : "Workspace agent asks"
        case .blocked:
            if item.secret != nil { return "API key requested" }
            let name = item.orchestratorId.flatMap(store.orchestrator).map(\.displayName)
            return name.map { "\($0) asks" } ?? "Blocked"
        case .pr: return "Pull request"
        case .done: return "Done"
        case .plan: return "Review plan"
        case .ops: return item.delivery?.command != nil ? "Needs you to act" : "Ops result"
        case .answer: return "Answer"
        case .system: return "This Mac"
        case .report:
            let name = item.orchestratorId.flatMap(store.orchestrator).map(\.displayName)
            return name.map { "Report from \($0)" } ?? "Agent feedback"
        case .unknown: return "Needs you"
        }
    }

    /// The outcome's label over the title: "Review plan", "Needs you to act", "Answer".
    private func outcomeBadge(_ d: OutcomeDelivery) -> some View {
        HStack(spacing: 6) {
            Image(systemName: Self.outcomeSymbol(item.kind)).font(.system(size: 10.5, weight: .semibold))
            Text(kindLabel).font(Theme.font(11.5, .medium))
        }
        .foregroundStyle(kindColor)
    }

    static func outcomeSymbol(_ kind: AttentionKind) -> String {
        switch kind {
        case .plan: return "doc.text.magnifyingglass"
        case .ops: return "terminal"
        case .answer: return "text.bubble"
        default: return "circle"
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            if titled {
                Text("Needs you").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(index + 1)/\(count)").font(Theme.font(12)).foregroundStyle(Theme.textFaint).monospacedDigit()
            } else {
                Text("\(index + 1) of \(count)").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text).monospacedDigit()
            }
            Spacer(minLength: 4)
            if paging {
                iconButton("chevron.up", "Previous") { store.pageAttention(item.workspaceId, by: -1) }.disabled(count < 2)
                iconButton("chevron.down", "Next") { store.pageAttention(item.workspaceId, by: 1) }.disabled(count < 2)
            }
            // Snooze (1 hour … next week, or a custom time): a small clock, so the footer stays as it is. Not on an
            // idea card: the server snoozes only a Workspace's cards.
            if !item.isIdeaCard && !item.isSystemCard { SnoozeMenu(item: item) }
            if snapshot {
                Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                    .frame(width: 22, height: 22)
            } else {
            Menu {
                if item.isIdeaCard {
                    // No Dismiss: an idea card closes when its item is answered (the server has no dismiss for it).
                    Button("Open the idea") { store.openIdeaCard(item) }
                } else if item.isSystemCard {
                    // A load guard card (LoadStore.swift) is report-only: no Session to reply to or open, no snooze.
                    Button("Dismiss") { store.dismiss(item) }
                } else {
                Button("Reply") { store.startReply(to: item) }
                if store.canOpenSession(item) { Button(store.openLabel(item)) { store.openAttention(item) } }
                if let url = item.pr?.url, let u = URL(string: url) { Button("Open the pull request") { NSWorkspace.shared.open(u) } }
                Menu("Snooze") {
                    ForEach(SnoozePreset.allCases) { p in
                        Button(p.label) { store.snooze(item, until: p.date()) }
                    }
                }
                Divider()
                Button("Dismiss") { store.dismiss(item) }
                }
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                    .frame(width: 22, height: 22)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            }
            if !item.isIdeaCard { iconButton("xmark", "Dismiss") { store.dismiss(item) } }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var kindColor: Color {
        switch item.kind {
        case .approval, .blocked: return Theme.warning
        case .pr: return Theme.accent
        case .done: return Theme.ok
        case .plan: return Theme.accent
        case .ops: return item.delivery?.command != nil ? Theme.warning : Theme.ok
        case .answer: return Theme.ok
        case .system: return Theme.warning
        case .report: return Theme.accent
        case .unknown: return Theme.text
        }
    }

    private func iconButton(_ system: String, _ help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: system).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(Theme.text)
                .frame(width: 22, height: 22).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
    }

    /// `approval` / `blocked`: one button per option (its description as a tooltip and second line).
    private var options: some View {
        let sending = item.paneId.map { store.answering.contains($0) } ?? false
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle().fill(Theme.warning).frame(width: 6, height: 6)
                Text(kindLabel).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.warning).lineLimit(1)
                Spacer()
                if sending { Spinner(size: 10, color: Theme.text) }
            }
            ForEach(Array(item.options.enumerated()), id: \.offset) { i, opt in
                Button { store.answer(item, optionIndex: i) } label: {
                    NeedsYouOptionLabel(option: opt)
                }
                .buttonStyle(RowButtonStyle())
                .disabled(sending)
                .help(opt.description ?? opt.label)
            }
        }
    }

    @ViewBuilder private var footer: some View {
        if item.isIdeaCard {
            IdeaCardFooter(item: item)
        } else if item.delivery != nil {
            VStack(alignment: .leading, spacing: 10) {
                // An answer whose refs name a PR: Merge sits above its decisions.
                if item.pr != nil {
                    MergeErrorLine(item: item)
                    HStack {
                        Spacer()
                        CardMergeSlot(item: item, armed: $mergeArmed)
                    }
                }
                OutcomeActions(item: item, noting: outcomeNoting, note: outcomeNoting == nil ? "" : "Make alerts re-arm after they fire, and leave push out of v1: email only.")
            }
            .padding(.horizontal, 14).padding(.bottom, 14)
        } else {
            prFooter
        }
    }

    /// The footer at any width: one row when it fits; then Dismiss as an icon (its menu keeps every action); then two rows
    /// (Open and Dismiss, then Merge or Fix checks). Labels never wrap (the narrow Overview sidebar crushed them letter
    /// by letter).
    private var prFooter: some View {
        VStack(alignment: .leading, spacing: 10) {
            MergeErrorLine(item: item)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { leadingActions; Spacer(minLength: 4); dismissButton(compact: false); trailingActions }
                HStack(spacing: 8) { leadingActions; Spacer(minLength: 4); dismissButton(compact: true); trailingActions }
                VStack(alignment: .trailing, spacing: 8) {
                    HStack(spacing: 8) { leadingActions; Spacer(minLength: 4); dismissButton(compact: true) }
                    HStack(spacing: 8) { Spacer(minLength: 0); trailingActions }
                }
            }
        }
        .padding(.horizontal, 14).padding(.bottom, 14)
    }

    /// Show in chat, or the small Open icon (only when it goes somewhere: a live tab or a closed one's transcript).
    @ViewBuilder private var leadingActions: some View {
        if item.chat != nil { ShowInChatButton(item: item) }
        if store.canOpenSession(item), item.kind != .done, !mergeArmed, item.chat == nil {
            Button { store.openAttention(item) } label: {
                Image(systemName: "arrow.up.forward.square").font(.system(size: 12)).foregroundStyle(Theme.text)
            }
            .buttonStyle(.plain)
            .help(store.openLabel(item))
        }
    }

    @ViewBuilder private func dismissButton(compact: Bool) -> some View {
        if !mergeArmed { DismissSplitButton(item: item, compact: compact) }
    }

    /// Any card with a PR: Merge (two taps), Fix checks, or a lock; then Open when there is no Merge.
    @ViewBuilder private var trailingActions: some View {
        // Any card with a PR: Merge (two taps), or why not as a muted chip.
        if item.pr != nil { CardMergeSlot(item: item, armed: $mergeArmed) }
        // An orphan system card: Stop (two taps), the only way Shephrd ever signals the process.
        if item.canStopOrphan { OrphanStopButton(item: item) }
        // A merged or closed PR's card: its ✓ and Dismiss are the actions, no primary Open.
        if !item.prSettled, item.pr == nil || !(item.canMerge || store.mergeProgress[AppStore.mergeKey(item)] != nil),
           item.kind == .done || (item.kind == .pr && item.actions.contains("open")),
           store.canOpenSession(item) || item.pr != nil {
            Button { store.openAttention(item) } label: {
                Text("Open").font(Theme.font(13, .semibold)).foregroundStyle(Theme.page).lineLimit(1)
                    .padding(.horizontal, 16).padding(.vertical, 7)
                    .background(Capsule().fill(Theme.textStrong))
                    .fixedSize()
            }
            .buttonStyle(.plain)
            .help(store.openLabel(item))
        }
    }
}

/// "Stop" on an orphaned-work card, then "Stop process group N?" to confirm (it resets after 5 s). Sends SIGTERM to that
/// group through the server (`AppStore.stopOrphan`); nothing stops it on its own.
struct OrphanStopButton: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem
    @State private var armed = false
    @State private var busy = false

    var body: some View {
        Button {
            if !armed {
                armed = true
                Task { try? await Task.sleep(for: .seconds(5)); armed = false }
                return
            }
            busy = true
            Task {
                await store.stopOrphan(item)
                busy = false
                armed = false
            }
        } label: {
            HStack(spacing: 6) {
                if busy { Spinner(size: 10, color: Theme.page) } else { Image(systemName: "stop.fill").font(.system(size: 10, weight: .bold)) }
                Text(armed ? "Stop group \(item.orphan?.pgid ?? 0)?" : "Stop").font(Theme.font(13, .semibold)).lineLimit(1)
            }
            .foregroundStyle(Theme.page)
            .padding(.horizontal, 16).padding(.vertical, 7)
            .background(Capsule().fill(armed ? Theme.destructive : Theme.textStrong))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .help(armed ? "Click again to send SIGTERM to process group \(item.orphan?.pgid ?? 0)" : "Stop this orphaned work (SIGTERM to its process group)")
    }
}

/// One option button's face on a card: its label, and its description as a second line.
struct NeedsYouOptionLabel: View {
    var option: PromptOption

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(option.label).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
            if let d = option.description {
                Text(d).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
        .contentShape(Rectangle())
    }
}

/// "Dismiss ▾": the button dismisses; the chevron holds Dismiss, Open session and Close session.
/// `compact`: an × in place of the word, for a narrow card.
struct DismissSplitButton: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    var compact = false

    var body: some View {
        let isSession = item.orchestratorId.flatMap(store.orchestrator)?.session != nil
        HStack(spacing: 0) {
            Button { store.dismiss(item) } label: {
                Group {
                    if compact {
                        Image(systemName: "xmark").font(.system(size: 10.5, weight: .semibold)).padding(.vertical, 2)
                    } else {
                        Text("Dismiss").font(Theme.font(13, .medium)).lineLimit(1)
                    }
                }
                .foregroundStyle(Theme.textStrong)
                .padding(.leading, compact ? 11 : 13).padding(.trailing, 9).padding(.vertical, 7)
                .contentShape(Rectangle())
                .fixedSize()
            }
            .buttonStyle(.plain)
            .help("Dismiss")
            Rectangle().fill(Theme.line).frame(width: 1, height: 16)
            if snapshot {
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 8).padding(.vertical, 9)
            } else {
            Menu {
                Button("Dismiss") { store.dismiss(item) }
                if store.canOpenSession(item) { Button(store.openLabel(item)) { store.openAttention(item) } }
                if isSession || item.actions.contains("close") { Button("Close session") { store.closeSession(item) } }
            } label: {
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 8).padding(.vertical, 9)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            }
        }
        .background(Capsule().fill(Theme.ink3))
    }
}

/// The PR inside a card: title, then `owner/repo#n · +a −d · author`, checks and draft badges.
struct PRMiniCard: View {
    var pr: AttentionPr

    var body: some View {
        Button { if let u = URL(string: pr.url) { NSWorkspace.shared.open(u) } } label: {
            VStack(alignment: .leading, spacing: 7) {
                Text(pr.title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull")
                        .font(.system(size: 10.5)).foregroundStyle(pr.state == "draft" ? Theme.textFaint : Theme.ok)
                    Text(repoRef).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).layoutPriority(2)
                    if let a = pr.additions { Text("+\(a)").font(Theme.font(12, .medium)).foregroundStyle(Theme.ok).fixedSize() }
                    if let d = pr.deletions { Text("−\(d)").font(Theme.font(12, .medium)).foregroundStyle(Theme.destructive).fixedSize() }
                    if let author = pr.author { Text(author).font(Theme.font(12)).foregroundStyle(Theme.textFaint).lineLimit(1).truncationMode(.tail) }
                    Spacer(minLength: 0)
                }
                HStack(spacing: 6) {
                    if let checks = pr.checks { ChecksBadge(checks: checks) }
                    if pr.state == "draft" { Pill(text: "Draft", fill: .clear, color: Theme.text, size: 10.5, dashed: true) }
                    if pr.state == "merged" { Pill(text: "Merged", fill: Theme.merged.opacity(0.15), color: Theme.merged, size: 10.5) }
                    if pr.mergeable == false { Pill(text: "Conflicts", fill: Theme.destructive.opacity(0.14), color: Theme.destructive, size: 10.5) }
                }
            }
            .padding(.horizontal, 11).padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.lineFaint))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(pr.url)
    }

    private var repoRef: String {
        let repo = pr.repo.map { $0.split(separator: "/").last.map(String.init) ?? $0 } ?? "PR"
        return "\(repo)#\(pr.number.map(String.init) ?? "")"
    }
}

struct ChecksBadge: View {
    var checks: String
    /// With counts: "3 of 5 checks passing", "1 check failing", "2 checks pending".
    var counts: AttentionPr.CheckCounts? = nil
    var body: some View {
        let (icon, color, label): (String, Color, String) = {
            switch checks {
            case "passing": return ("checkmark.circle.fill", Theme.ok, counts.map { "\($0.passing) \($0.passing == 1 ? "check" : "checks") passing" } ?? "Checks passing")
            case "failing": return ("xmark.circle.fill", Theme.destructive, counts.map { "\($0.failing) of \($0.passing + $0.failing + $0.pending) checks failing" } ?? "Checks failing")
            default: return ("clock.fill", Theme.warning, counts.map { "\($0.pending) of \($0.passing + $0.failing + $0.pending) checks pending" } ?? "Checks pending")
            }
        }()
        HStack(spacing: 4) {
            Image(systemName: icon).font(.system(size: 9.5))
            Text(label).font(Theme.font(10.5, .medium))
        }
        .foregroundStyle(color)
        .padding(.horizontal, 7).padding(.vertical, 2.5)
        .background(Capsule().fill(color.opacity(0.13)))
    }
}

/// The request ledger (`GET /workspaces/:id/requests`): each request's status, text, its Sessions (links to their tabs)
/// and PRs (chips). Re-read on `workspace-agent` events while it has been opened.
struct RequestsPopover: View {
    @Environment(AppStore.self) private var store
    var workspace: Workspace

    var body: some View {
        let list = store.requests[workspace.id] ?? []
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Requests").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                Text("\(list.count)").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                Spacer()
            }
            .padding(14)
            Rectangle().fill(Theme.line).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if list.isEmpty {
                        Text(store.requests[workspace.id] == nil ? "Loading…" : "No requests yet. Ask the Workspace agent for something.")
                            .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).padding(14)
                    }
                    ForEach(list) { r in
                        RequestRow(request: r)
                        Rectangle().fill(Theme.lineFaint).frame(height: 1)
                    }
                }
            }
            .frame(maxHeight: 420)
        }
        .frame(width: 440)
        .background(Theme.surface)
        .task { await store.loadRequests(workspaceId: workspace.id) }
    }
}

struct RequestRow: View {
    @Environment(AppStore.self) private var store
    var request: RequestRecord

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                RequestStatusPill(status: request.status)
                Text(request.text).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Text(Fmt.ago(request.updatedAt ?? request.createdAt)).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
            if !request.sessions.isEmpty || !request.prs.isEmpty {
                FlowRow(spacing: 6) {
                    ForEach(request.sessions, id: \.orchestratorId) { s in
                        Button { store.jump(to: s.orchestratorId) } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "square.stack").font(.system(size: 9.5))
                                Text(s.label).font(Theme.font(11.5, .medium)).lineLimit(1)
                            }
                            .foregroundStyle(store.orchestrator(s.orchestratorId) == nil ? Theme.textFaint : Theme.textStrong)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(Capsule().fill(Theme.ink2))
                        }
                        .buttonStyle(.plain)
                        .disabled(store.orchestrator(s.orchestratorId) == nil)
                        .help(store.orchestrator(s.orchestratorId) == nil ? "Closed" : "Open its tab")
                    }
                    ForEach(request.prs, id: \.url) { pr in
                        Button { if let u = URL(string: pr.url) { store.open(u) } } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.triangle.pull").font(.system(size: 9.5))
                                Text(pr.number.map { "#\($0)" } ?? "PR").font(Theme.font(11.5, .medium))
                                if let t = pr.title { Text(t).font(Theme.font(11.5)).lineLimit(1) }
                            }
                            .foregroundStyle(Theme.textStrong)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(Capsule().fill(Theme.accent.opacity(0.14)))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
    }
}

struct RequestStatusPill: View {
    var status: RequestStatus
    var body: some View {
        let (label, color): (String, Color) = {
            switch status {
            case .open: return ("Open", Theme.text)
            case .inProgress: return ("In progress", Theme.accent)
            case .review: return ("Review", Theme.warning)
            case .done: return ("Done", Theme.ok)
            case .cancelled: return ("Cancelled", Theme.textFaint)
            case .unknown: return ("?", Theme.textFaint)
            }
        }()
        Text(label).font(Theme.font(10.5, .semibold)).foregroundStyle(color)
            .padding(.horizontal, 6).padding(.vertical, 1.5)
            .background(Capsule().fill(color.opacity(0.14)))
            .fixedSize()
    }
}
