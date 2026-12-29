import AppKit
import SwiftUI

/// "Needs you": the top of the Workspace agent tab's right column. One dark rounded card at a time from
/// `GET /workspaces/:id/attention` (live via `attention` events): header with "1/N", ↑/↓ paging, a ⋯ menu and ×;
/// title, age, the two-line headline (click to reply); a nested PR card; the collapsed Details and a "⚠ Check" line
/// (CardDetails.swift); footer actions (split Dismiss, Merge / options / Open).
/// A delivered plan/ops/answer outcome (`item.delivery`) shows its own detail and decision buttons instead
/// (`OutcomeDetail`, `OutcomeActions` in OutcomeCard.swift).
///
/// Aqua redesign: the card is a paper card (radius 18). With `queue` on (the Workspace's right column, where it sits on
/// the aqua field) the other cards are listed under it as a hairline-separated queue with their ages, then a
/// "N more · Cleared N" footer. What sits beside the card takes its ink from `NeedsInk` (on the field or on paper).
struct NeedsYouView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.onNeedsField) private var onField
    /// A Workspace's id, `IdeaCards.scope` for the idea cards (#90: Overview's Ideas group), or `Supervisor.id`.
    var workspaceId: String
    /// False where a header above already says "Needs you" and counts (the Workspace's right column): the card then
    /// shows only "1 of N" and its actions, not the title a second time.
    var titled = true
    /// The other cards as a queue under the current one, and the "N more · Cleared N" footer (the right column).
    var queue = false
    /// The collapsed "Cleared N" row under the stack; the Overview shows one for every Workspace instead.
    var showsCleared = true
    /// The queue shows every card, not only the first `queueShown`.
    @State private var showAllQueue = false
    /// The footer's "Cleared N" list is open.
    @State private var clearedOpen = false
    static let queueShown = 4

    init(workspace: Workspace, titled: Bool = true, queue: Bool = false, showsCleared: Bool = true) {
        workspaceId = workspace.id; self.titled = titled; self.queue = queue; self.showsCleared = showsCleared
    }

    /// The paged card for a feed that isn't a Workspace's: `IdeaCards.scope`, `SystemCards.scope`, `Supervisor.id`.
    init(scope: String) { workspaceId = scope }

    var body: some View {
        let items = store.attentionItems(workspaceId)
        let index = items.isEmpty ? 0 : min(store.currentAttentionIndex(workspaceId), items.count - 1)
        VStack(alignment: .leading, spacing: queue ? 0 : 8) {
            stack
            if queue { queueList(items, current: index) }
            // Cards an agent is fixing (RecoveryViews.swift): what it is on and for how long, nothing to press.
            if workspaceId != IdeaCards.scope && workspaceId != Supervisor.id { RecoveringRow(workspaceId: workspaceId) }
            // Snoozed cards (SnoozeViews.swift): a collapsed row under the stack. Not for the idea cards: the server
            // snoozes only a Workspace's cards.
            if workspaceId != IdeaCards.scope && workspaceId != Supervisor.id { SnoozedRow(workspaceId: workspaceId) }
            // Cards that cleared themselves (ClearedViews.swift): merged PRs, ended requests. History, nothing to do.
            // In the queue layout the footer's "Cleared N" opens them instead.
            if workspaceId != IdeaCards.scope && workspaceId != Supervisor.id && !queue && showsCleared { ClearedRow(workspaceId: workspaceId) }
        }
        // The current card changing (pager, answered, dismissed, a new one arriving) and queue rows entering or leaving.
        .motion(Motion.standard, value: items.map(\.id))
        .motion(Motion.standard, value: items.isEmpty ? nil : items[index].id)
    }

    /// The cards after the current one (wrapping round), the first `queueShown` until "N more"; then the footer.
    @ViewBuilder private func queueList(_ items: [AttentionItem], current: Int) -> some View {
        let ink = NeedsInk(onField: onField)
        let order = items.isEmpty ? [] : (Array((current + 1)..<items.count) + Array(0..<current))
        let shown = showAllQueue ? order : Array(order.prefix(Self.queueShown))
        let hidden = order.count - shown.count
        let cleared = (workspaceId != IdeaCards.scope && workspaceId != Supervisor.id) ? store.clearedItems(workspaceId) : []
        VStack(alignment: .leading, spacing: 0) {
            ForEach(shown.map { items[$0] }) { item in
                NeedsYouQueueRow(title: store.cardTitle(item), at: item.at) {
                    let now = store.attentionItems(workspaceId)
                    guard let to = now.firstIndex(where: { $0.id == item.id }) else { return }
                    withAnimation(Motion.standard) { store.pageAttention(workspaceId, by: to - store.currentAttentionIndex(workspaceId)) }
                }
                .motionTransition(Motion.item)
            }
            if order.count > Self.queueShown || !cleared.isEmpty {
                HStack(spacing: 8) {
                    if order.count > Self.queueShown {
                        Button { withAnimation(Motion.standard) { showAllQueue.toggle() } } label: {
                            Text(showAllQueue ? "Show fewer" : "\(hidden) more").contentTransition(.numericText())
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(showAllQueue ? "Show only the next \(Self.queueShown)" : "Show every card that needs you")
                    }
                    Spacer(minLength: 4)
                    if !cleared.isEmpty {
                        Button { withAnimation(Motion.standard) { clearedOpen.toggle() } } label: {
                            HStack(spacing: 4) {
                                Text("Cleared \(cleared.count)").contentTransition(.numericText())
                                Image(systemName: "chevron.right").font(.system(size: 8.5, weight: .semibold))
                                    .rotationEffect(.degrees(clearedOpen ? 90 : 0))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help("Cards that cleared themselves: merged PRs, ended requests")
                        .accessibilityValue(clearedOpen ? "expanded" : "collapsed")
                    }
                }
                .font(Theme.font(12)).foregroundStyle(ink.muted)
                .padding(.top, 12).padding(.bottom, 4)
                if clearedOpen {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(cleared) { item in
                            ClearedItemRow(item: item)
                        }
                    }
                    .padding(.top, 6)
                    .motionTransition(Motion.item)
                }
            }
        }
        .padding(.top, items.isEmpty ? 0 : 10)
    }

    @ViewBuilder private var stack: some View {
        let items = store.attentionItems(workspaceId)
        if items.isEmpty {
            // In the queue layout the column draws its own empty state (`WorkspaceRightColumn`).
            if !queue {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle").font(.system(size: 12)).foregroundStyle(onField ? Theme.onField : Theme.ok)
                    Text("Nothing needs you").font(Theme.font(13)).foregroundStyle(onField ? Theme.onFieldMuted : Theme.text)
                    Spacer()
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(onField ? Theme.onFieldLine : Theme.line))
                .motionTransition(Motion.item)
            }
        } else {
            let index = min(store.currentAttentionIndex(workspaceId), items.count - 1)
            // A ZStack, so the card leaving and the one arriving cross over in place instead of stacking for a moment.
            ZStack(alignment: .topLeading) {
                NeedsYouCard(item: items[index], index: index, count: items.count, titled: titled, showsPager: !queue)
                    .id(items[index].id)
                    .motionTransition(Motion.item)
            }
        }
    }
}

struct NeedsYouCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    var index: Int
    var count: Int
    /// "Inbox" before the position; off when the section above already carries that title.
    var titled = true
    /// The inline merge confirm is showing (`MergeControl`): the footer drops Dismiss to make room.
    /// `--render-merge-confirm` starts it true.
    @State var mergeArmed = false
    /// `--render-outcome-cards`: open the outcome card's note field (Request changes / Retry) for the snapshot.
    var outcomeNoting: OutcomeDecisionKind? = nil
    /// ←/→ and ↑/↓ (`NeedsYouKeyboard.swift`) and the chevrons page the feed (`pageAttention`). Off where the card isn't one page of its feed: the idea page's own cards.
    var paging = true
    /// The "‹ 1 / 11 ›" in the footer: off in the queue layout, where the field's top row carries it (`NeedsYouPager`).
    var showsPager = true
    /// `--render-idea-cards`: an idea card's note field open, with this draft.
    var ideaNote: String? = nil
    /// `--render-card-fixtures`: start with Details open, for the snapshot.
    var detailsOpen = false
    /// The card sits on the aqua field (the right column): no hairline edge, the focus ring is ink.
    @Environment(\.onNeedsField) private var onField
    @Environment(\.needsKeyFocus) private var keyFocus

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            VStack(alignment: .leading, spacing: 10) {
                // The age is in the meta line above (`header`).
                Text(displayTitle).font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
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
                        Text(headline).font(Theme.font(13.5)).foregroundStyle(Theme.textStrong).lineSpacing(3)
                            .multilineTextAlignment(.leading)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .help(item.isIdeaCard ? "Open the idea" : "Reply to this in the Workspace agent's chat")
                }
                if item.group == nil, let refs = item.chat?.refs, !refs.isEmpty { ChatRefChips(refs: refs) }
                if let pr = item.pr { PRMiniCard(pr: pr, workspaceId: item.workspaceId, orchestratorId: item.orchestratorId) }
                // What an agent did about this card's failed action, and what is left for you (RecoveryViews.swift).
                if let r = item.recovery { RecoveryBlock(recovery: r) }
                if let media = item.media, !media.isEmpty { CardMediaView(media: media).environment(\.viewerContext, viewerContext) }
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
            .padding(.horizontal, 18).padding(.top, 6).padding(.bottom, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
            footer
        }
        // The card's own content is on paper, whatever the card sits on.
        .environment(\.onNeedsField, false)
        // Aqua: a paper card (radius 18), no shadow; a hairline edge only where it sits on paper, not on the field.
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).fill(Theme.page))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line).opacity(onField ? 0 : 1))
        // A notification click landed on this card (`AppStore.needsYouFocus`): outlined for a moment.
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(onField ? Theme.onField : Theme.accent, lineWidth: 2).opacity(focused ? 1 : 0))
        .motion(Motion.standard, value: focused)
        // Its field is under keyboard control (←/→, ↑/↓ or ⌥ with them, `NeedsYouKeyboard.swift`): a focus ring 4 pt outside the card,
        // so a strip of the ground shows between them and it reads on the aqua field and on paper, light and dark.
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard + 4, style: .continuous)
            .strokeBorder(onField ? Theme.onField : Theme.accent, lineWidth: 2).padding(-4).opacity(keyFocus ? 1 : 0))
        .motion(Motion.quick, value: keyFocus)
        .motion(Motion.standard, value: mergeArmed)
        // Its PR as GitHub has it now, each time the card comes into view and when the app comes to the front: a PR
        // merged elsewhere flips to "✓ Merged", a conflicting one to "Fix conflicts" (`GET /attention/pr-status`).
        .task(id: item.id) { if !snapshot { await store.refreshCardPr(item) } }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            guard !snapshot else { return }
            Task { await store.refreshCardPr(item, force: true) }
        }
    }

    private var focused: Bool { store.needsYouFocus?.cardId == item.id }

    /// What the maximised image viewer shows of this card in its one bar: the title, the headline as the subtitle, and the
    /// actions that are safe from there (Open, Open the PR). Merge and Dismiss stay on the card, where their confirm is.
    private var viewerContext: ChatMediaViewerContext {
        var actions: [ViewerBarAction] = []
        if store.canOpenSession(item) {
            actions.append(ViewerBarAction(id: "open", title: store.openLabel(item), symbol: "arrow.up.forward.square") { [store, item] in store.openAttention(item) })
        }
        if let pr = item.pr {
            actions.append(ViewerBarAction(id: "pr", title: pr.number.map { "PR #\($0)" } ?? "Open PR", symbol: "arrow.triangle.pull") { [store, item] in
                store.showPR(url: pr.url, workspaceId: item.workspaceId, orchestratorId: item.orchestratorId)
            })
        }
        return ChatMediaViewerContext(title: displayTitle, subtitle: headline, actions: actions)
    }

    /// A `blocked` item's title is "<tab name>: <question>": show the question, the tab goes in the header.
    /// An outcome card's title is "<Review plan|Needs you to act|…>: <Session>": the badge says the first half.
    private var displayTitle: String { store.cardTitle(item) }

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

    /// The meta line: "Inbox" where no header above says it, the age, the Session it came from.
    private var meta: String {
        let source = item.orchestratorId.flatMap(store.orchestrator).flatMap { $0.isWorkspaceAgent ? nil : $0.displayName }
        return [titled ? "Inbox" : nil, Fmt.agoLong(item.at), source].compactMap { $0 }.joined(separator: " · ")
    }

    /// "‹ 1 / 11 ›": the card's place in its feed, with the chevrons where it pages (`paging`). In the footer.
    @ViewBuilder private var pager: some View {
        if count > 1 && showsPager {
            HStack(spacing: 2) {
                if paging { iconButton("chevron.left", "Previous") { withAnimation(Motion.standard) { store.pageAttention(item.workspaceId, by: -1) } } }
                Text("\(index + 1) / \(count)").font(Theme.mono(11.5)).foregroundStyle(Theme.textFaint).monospacedDigit()
                    .contentTransition(.numericText())
                    .accessibilityLabel("\(index + 1) of \(count)")
                if paging { iconButton("chevron.right", "Next") { withAnimation(Motion.standard) { store.pageAttention(item.workspaceId, by: 1) } } }
            }
            .fixedSize()
        }
    }

    private var header: some View {
        HStack(spacing: 4) {
            // Aqua: the position and the paging moved to the footer's pager ("‹ 1 / 11 ›"); this row is the meta line
            // and the quiet icons.
            Text(meta).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 4)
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
                if let url = item.pr?.url {
                    Button("Open the pull request") { store.showPR(url: url, workspaceId: item.workspaceId, orchestratorId: item.orchestratorId) }
                    if let u = URL(string: url) { Button("Open on GitHub") { NSWorkspace.shared.open(u) } }
                }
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
            if !item.isIdeaCard { iconButton("xmark", "Dismiss") { withAnimation(Motion.standard) { store.dismiss(item) } } }
        }
        .padding(.leading, 18).padding(.trailing, 10).padding(.top, 12).padding(.bottom, 2)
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
            Image(systemName: system).font(.system(size: 10.5, weight: .semibold))
                .frame(width: 22, height: 22)
        }
        .buttonStyle(CardIconButtonStyle())
        .help(help)
        .accessibilityLabel(help)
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
                .buttonStyle(RowButtonStyle(radius: Theme.radiusLg))
                .disabled(sending)
                .help(opt.description ?? opt.label)
            }
        }
    }

    @ViewBuilder private var footer: some View {
        if item.isIdeaCard {
            IdeaCardFooter(item: item)
            pagerRow.padding(.horizontal, 18).padding(.bottom, 14)
        } else if item.delivery != nil {
            VStack(alignment: .leading, spacing: 10) {
                // An answer whose refs name a PR: Merge sits above its decisions.
                if item.pr != nil {
                    MergeErrorLine(item: item)
                    HStack {
                        Spacer()
                        CardMergeSlot(item: item, armed: $mergeArmed)
                        if let pr = item.pr, OpenBoardButton.shows(mergeArmed: mergeArmed) { OpenBoardButton(repo: pr.repo, number: pr.number, url: pr.url) }
                    }
                }
                OutcomeActions(item: item, noting: outcomeNoting, note: outcomeNoting == nil ? "" : "Make alerts re-arm after they fire, and leave push out of v1: email only.")
                pagerRow
            }
            .padding(.horizontal, 18).padding(.bottom, 16)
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
            // An option card: the options sit above, and this row is the quiet controls only: the chat / Open icon at the
            // leading edge, Dismiss as a quiet text button at the trailing edge, one row at any width.
            if isOptionCard {
                HStack(spacing: 8) { leadingActions; Spacer(minLength: 4); dismissButton(compact: false, quiet: true) }
            } else {
            // Aqua: the answer comes first (Merge / Open / Stop), then the quiet ones, then the pager at the trailing
            // edge; when the row is too narrow the pager takes a row of its own, then Dismiss folds to its icon.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { trailingActions; dismissButton(compact: false); leadingActions; Spacer(minLength: 4); pager }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) { trailingActions; dismissButton(compact: false); leadingActions; Spacer(minLength: 0) }
                    pagerRow
                }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) { trailingActions; dismissButton(compact: true); leadingActions; Spacer(minLength: 0) }
                    pagerRow
                }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) { trailingActions; Spacer(minLength: 0) }
                    HStack(spacing: 8) { dismissButton(compact: true); leadingActions; Spacer(minLength: 0); pager }
                }
            }
            }
        }
        .padding(.horizontal, 18).padding(.bottom, 16)
    }

    /// The pager on a row of its own, at the trailing edge (nothing when the card is alone in its feed).
    @ViewBuilder private var pagerRow: some View {
        if count > 1 && showsPager { HStack(spacing: 0) { Spacer(minLength: 0); pager } }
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

    /// A card whose answer is its stacked options (`options`), not a Merge / Open.
    private var isOptionCard: Bool {
        item.prompt == nil && item.screenPrompt == nil && !item.isIdeaCard && !item.options.isEmpty && (item.kind == .approval || item.kind == .blocked)
    }

    @ViewBuilder private func dismissButton(compact: Bool, quiet: Bool = false) -> some View {
        if !mergeArmed { DismissSplitButton(item: item, compact: compact, quiet: quiet) }
    }

    /// Any card with a PR: Merge (two taps), or why it can't merge and Fix / Merge anyway; then Open.
    @ViewBuilder private var trailingActions: some View {
        // Any card with a PR: Merge (two taps), or why not as a muted chip.
        if item.pr != nil { CardMergeSlot(item: item, armed: $mergeArmed) }
        if let pr = item.pr, OpenBoardButton.shows(mergeArmed: mergeArmed) { OpenBoardButton(repo: pr.repo, number: pr.number, url: pr.url) }
        // An orphan system card: Stop (two taps), the only way Shephrd ever signals the process.
        if item.canStopOrphan { OrphanStopButton(item: item) }
        // A merged or closed PR's card: its ✓ and Dismiss are the actions, no Open.
        // Open stays on every PR card: the aqua primary when nothing can be merged, an outlined secondary beside Merge
        // (hidden while the confirm is open, which needs the width).
        let merging = item.canMerge || store.mergeProgress[AppStore.mergeKey(item)] != nil
        if !item.prSettled, !mergeArmed,
           item.kind == .done || (item.kind == .pr && item.actions.contains("open")),
           store.canOpenSession(item) || item.pr != nil {
            let secondary = item.pr != nil && merging
            Button { store.openAttention(item) } label: {
                // Aqua: the one button that answers is the aqua field with `onField` text; beside Merge it is outlined.
                Text("Open").font(Theme.font(13, .semibold)).foregroundStyle(secondary ? Theme.textStrong : Theme.onField).lineLimit(1)
                    .padding(.horizontal, 18).padding(.vertical, 8)
                    .background(secondary ? AnyShapeStyle(Color.clear) : AnyShapeStyle(Theme.field), in: Capsule())
                    .overlay(Capsule().strokeBorder(secondary ? Theme.line : Color.clear))
                    .fixedSize()
            }
            .buttonStyle(CardPressStyle())
            .help(store.openLabel(item))
        }
    }
}

extension AppStore {
    /// A card's title as the card shows it (`NeedsYouCard`), also the text of its row in the queue under the card.
    func cardTitle(_ item: AttentionItem) -> String {
        // A hook-captured prompt: who is asking; the question itself is in the prompt block below.
        if let p = item.prompt {
            let name = item.orchestratorId.flatMap(orchestrator).map(\.displayName) ?? "A Session"
            return p.kind == .permission ? "\(name) needs your permission" : "\(name) is asking you"
        }
        // An agent's `request_secret`: who asks, and for which key.
        if let s = item.secret { return "\(s.who) needs \(s.name)" }
        // A terminal prompt: its question in plain words (who asks is in the prompt block below).
        if let sp = item.screenPrompt { return sp.question ?? "Waiting on something in its terminal" }
        // An idea card: "<idea>: <what>", so a list mixing ideas reads by idea.
        if item.isIdeaCard { return IdeaCards.displayTitle(item, ideaName: idea(of: item)?.name) }
        // A chat answer's title is the user's question as is.
        if item.delivery != nil, item.chat == nil, let r = item.title.range(of: ": ") { return String(item.title[r.upperBound...]) }
        return item.kind == .blocked ? question(of: item) : item.title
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
                if busy { Spinner(size: 10, color: armed ? Theme.page : Theme.onField) } else { Image(systemName: "stop.fill").font(.system(size: 10, weight: .bold)) }
                Text(armed ? "Stop group \(item.orphan?.pgid ?? 0)?" : "Stop").font(Theme.font(13, .semibold)).lineLimit(1)
            }
            .foregroundStyle(armed ? Theme.page : Theme.onField)
            .padding(.horizontal, 18).padding(.vertical, 8)
            .background(Capsule().fill(armed ? Theme.destructive : Theme.field))
            .fixedSize()
            .motion(Motion.quick, value: armed)
        }
        .buttonStyle(CardPressStyle())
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
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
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
    /// A plain text button with its menu chevron, no outline: the quiet secondary on an option card's footer.
    var quiet = false

    var body: some View {
        let isSession = item.orchestratorId.flatMap(store.orchestrator)?.session != nil
        HStack(spacing: 0) {
            Button { withAnimation(Motion.standard) { store.dismiss(item) } } label: {
                Group {
                    if compact {
                        Image(systemName: "xmark").font(.system(size: 10.5, weight: .semibold)).padding(.vertical, 2)
                    } else {
                        Text("Dismiss").font(Theme.font(13, .medium)).lineLimit(1)
                    }
                }
                .foregroundStyle(Theme.text)
                .padding(.leading, compact ? 11 : 13).padding(.trailing, 9).padding(.vertical, 7)
                .contentShape(Rectangle())
                .fixedSize()
            }
            .buttonStyle(.plain)
            .help("Dismiss")
            if !quiet { Rectangle().fill(Theme.line).frame(width: 1, height: 16) }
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
        // Aqua: a quiet outlined capsule, not a filled one.
        .background(Capsule().strokeBorder(Theme.line).opacity(quiet ? 0 : 1))
    }
}

/// The PR inside a card: title, then `owner/repo#n · +a −d · author`, checks and draft badges.
struct PRMiniCard: View {
    var pr: AttentionPr
    /// The card's Workspace and Session, for the PR viewer (`AppStore.showPR`).
    var workspaceId: String? = nil
    var orchestratorId: String? = nil
    @Environment(AppStore.self) private var store

    var body: some View {
        Button { store.showPR(url: pr.url, workspaceId: workspaceId, orchestratorId: orchestratorId) } label: {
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
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radiusLg))
        .contextMenu { if let u = URL(string: pr.url) { Button { NSWorkspace.shared.open(u) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") } } }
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
        .background(Theme.sheet)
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
                            .background(Capsule().fill(Theme.ink2))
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

// MARK: Aqua helpers

/// True for what is drawn directly on the aqua "Needs you" field (the Workspace's right column while anything waits):
/// the queue, the "Agents fixing" / "Snoozed" / "Cleared" rows and the card's edge read it to take `onField` ink.
/// A paper card inside the field sets it back to false for its own content.
private struct OnNeedsFieldKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    var onNeedsField: Bool {
        get { self[OnNeedsFieldKey.self] }
        set { self[OnNeedsFieldKey.self] = newValue }
    }
}

/// Ink for what sits beside a Needs-you card: `onField` tones on the aqua field, the page's text tones on paper.
struct NeedsInk {
    var strong: Color
    var muted: Color
    var line: Color
    var hover: Color

    init(onField: Bool) {
        strong = onField ? Theme.onField : Theme.textStrong
        muted = onField ? Theme.onFieldMuted : Theme.text
        line = onField ? Theme.onFieldLine : Theme.line
        hover = onField ? Theme.onField.opacity(0.08) : Theme.ink1
    }
}

/// One waiting card in the queue under the current one: its title and its age in mono, over a hairline. A click makes
/// it the current card. On hover the title moves 6 pt, as in the mock.
struct NeedsYouQueueRow: View {
    @Environment(\.onNeedsField) private var onField
    var title: String
    var at: Double
    var action: () -> Void
    @State private var hovering = false

    var body: some View {
        let ink = NeedsInk(onField: onField)
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(title).font(Theme.font(13.5, .medium)).foregroundStyle(ink.strong).lineLimit(1).truncationMode(.tail)
                    .offset(x: hovering ? 6 : 0)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // The mock's bare age ("53m"): `Fmt.ago` without its " ago".
                Text(Fmt.ago(at).replacingOccurrences(of: " ago", with: "")).font(Theme.mono(11.5)).foregroundStyle(ink.muted).fixedSize()
            }
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .motion(Motion.quick, value: hovering)
        .help("Show this card")
    }
}

/// A card's small icon buttons (page, snooze, ⋯, ×): faint, a soft round ground on hover.
struct CardIconButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        HoverWrap { hovering in
            configuration.label
                .foregroundStyle(hovering ? Theme.textStrong : Theme.text)
                .background(Circle().fill(hovering ? Theme.ink2 : .clear))
                .opacity(!enabled ? 0.4 : (configuration.isPressed ? 0.6 : 1))
                .contentShape(Rectangle())
                .animation(Motion.quick, value: hovering)
        }
    }
}

/// Press feedback for a card's capsule buttons: pushed in a little, never dimmed to grey.
struct CardPressStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .opacity(enabled ? 1 : 0.5)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}
