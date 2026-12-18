import SwiftUI

/// "Needs you" on the phone as the Mac's right-panel card (`NeedsYouCard` in mac/…/NeedsYouView.swift; here `AttentionCard`,
/// since `NeedsYouCard` is the Todo view's card of blocked Sessions), one at a time:
/// `NeedsYouDeck` pages through the items sideways, with a "‹ 3 / 8 ›" pager and the card's own "Inbox i/N". The inbox, a
/// project page's strip (through the inbox sheet) and the Overview all show this deck.
///
/// The card's parts are the ones the phone already shares with the Mac: `OutcomeRowDetail` (a delivered plan/ops/answer
/// and its decision), `ChatDecisionRowDetail` (a decision from the Workspace agent's chat), `ChatRefRow`, `CardMediaView`
/// (#26's QA media, drawn by the chat's own image views) and `InboxRow.reason` / `icon` / `color`. The body is short: the title, the two-line
/// `cardHeadline`, the key link and the buttons, with the rest behind a collapsed "Details" and a "⚠ Check" line
/// (`CardExtras`, CardDetails.swift) right above the buttons. Any card with a PR (a PR card, a Session's blocked or done
/// card, a decision or answer whose refs name one) has the Merge quick action under it (`CardMergeRow`: two taps, through
/// the allowlisted `/api/attention/merge`), or why it can't be merged. The card reads its PR again when it comes into view
/// (`/api/attention/pr-status`): a PR merged or closed elsewhere shows "✓ Merged" with Dismiss (`/api/attention/pr-dismiss`,
/// such cards only), and a conflicting one "Fix conflicts". An agent's feedback report (`report`) has Dismiss in its footer
/// and ⋯ menu (the same route); it also clears itself once its fix lands (server feedback.ts). Any other card's Dismiss
/// stays on the Mac.
struct AttentionCard: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let item: AttentionItem
    let index: Int
    let count: Int
    /// Shows the item's project on the header line (the Overview and the all-projects inbox mix projects).
    var showsProject = false
    var onOpen: () -> Void
    var onReply: () -> Void
    /// Opens the Merge confirm from the start (screenshots only).
    var mergeArmed = false
    /// An idea card on its own idea's page: no "Open idea".
    var onIdeaPage = false
    @State private var tapped = 0
    /// "Custom…" on the Snooze menu: the date picker sheet (SnoozeViews.swift).
    @State private var snoozeCustom = false

    var body: some View {
        let session = store.sessionName(item)
        VStack(alignment: .leading, spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: Theme.hairline)
            VStack(alignment: .leading, spacing: 10) {
                kindLine(session: session)
                Text(item.screenPrompt.map { $0.question ?? "Waiting on something in its terminal" }
                     ?? (item.isIdeaCard ? IdeaCards.displayTitle(item, ideaName: item.cardIdeaId.flatMap(store.idea)?.name) : Self.title(item, session: session)))
                    // Aqua: the card's title is set large and tight, as on the Mac's card.
                    .font(.title3.weight(.bold)).tracking(-0.4).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                Text(Date(timeIntervalSince1970: item.at / 1000), format: .relative(presentation: .named))
                    .font(.caption).foregroundStyle(Theme.text3)
                if let prompt = item.prompt {
                    // A Session's AskUserQuestion or permission, held open by the plugin's hook: every question and
                    // option, answered right here (PendingPromptCard.swift), as on the Mac's card.
                    PendingPromptCard(prompt: prompt)
                } else if let secret = item.secret {
                    // An agent's `request_secret`: a secure paste field instead of the summary and footer.
                    SecretRequestCard(request: secret).id(secret.id)
                } else if let sp = item.screenPrompt {
                    // An agent stuck on a terminal prompt read off its screen: its options, or its screen and a reply
                    // field (ScreenPromptCard.swift), as on the Mac's card.
                    ScreenPromptCard(item: item, prompt: sp).id(sp.id)
                } else if item.isIdeaCard {
                    // An idea card (#90): no chat to reply in; the headline is just read. The long summary is under
                    // Details (with its choices, below).
                    if !headline.isEmpty {
                        Text(headline).font(.subheadline).foregroundStyle(Theme.text2)
                            .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    }
                } else if item.delivery == nil, !headline.isEmpty {
                    // As on the Mac, the headline is a way in: tap it to answer in the chat. The long summary is
                    // under Details.
                    Button(action: reply) {
                        Text(headline)
                            .font(.subheadline).foregroundStyle(Theme.text2)
                            .lineLimit(3).multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Reply in the chat")
                }
                if item.delivery == nil, let refs = item.chat?.refs, !refs.isEmpty, !(item.chat?.isDecision ?? false) {
                    ChatRefRow(workspaceId: item.workspaceId, refs: refs)
                }
                if let pr = item.pr {
                    PRSummary(pr: pr)
                    // What an agent did about a failed action, and what is left for you (RecoveryViews.swift).
                    if let r = item.recovery { RecoveryBlock(recovery: r) }
                    CardMergeRow(item: item, armed: mergeArmed)
                }
                if let media = item.media, !media.isEmpty { CardMediaView(media: media) }
                if item.screenPrompt != nil {
                    // Its own body above; nothing more.
                } else if item.isIdeaCard {
                    // Details and the check line, then its choices: they go to `/api/ideas/:id/answer`; Redirect /
                    // Request changes ask for a note first.
                    CardExtras(item: item)
                    IdeaCardChoices(item: item)
                } else if let d = item.delivery {
                    OutcomeRowDetail(item: item, delivery: d)
                } else if let chat = item.chat, chat.isDecision {
                    ChatDecisionRowDetail(item: item, chat: chat, showsHeadline: false, onOpen: open)
                } else if item.prompt == nil && item.secret == nil {
                    // Details and the check line, above the footer's buttons.
                    CardExtras(item: item)
                }
            }
            .padding(14)
            if item.isIdeaCard {
                if !onIdeaPage, let id = item.cardIdeaId { ideaFooter(id) }
            } else if item.delivery == nil && !(item.chat?.isDecision ?? false) && item.secret == nil { footer }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // Aqua: a paper card (the page colour, hairline edge) on the aqua field (`NeedsField`, Inbox.swift).
        .card(radius: Theme.Radius.card, fill: Theme.bg)
        .sensoryFeedback(.impact(weight: .light), trigger: tapped)
        // Long press: Snooze (the deck's sideways swipe pages, the page scrolls vertically). Not on an idea card: the
        // server snoozes only a Workspace's cards.
        .contextMenu {
            if !item.isIdeaCard {
                Section("Snooze until") { SnoozeMenuItems(item: item, custom: $snoozeCustom) }
            }
        }
        .sheet(isPresented: $snoozeCustom) { SnoozeCustomSheet(item: item) }
        // Its PR as GitHub has it now, each time the card comes into view and when the app comes back to the front: a
        // PR merged elsewhere flips to "✓ Merged" + Dismiss, a conflicting one to "Fix conflicts".
        .task(id: item.id) { await store.refreshCardPr(item) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await store.refreshCardPr(item, force: true) } }
        }
    }

    private var headline: String { item.cardHeadline }

    /// "Inbox  2/5" (the Mac card's header), the project when the deck mixes them, and ⋯.
    private var header: some View {
        HStack(spacing: 8) {
            Text("Inbox").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
            Text("\(index + 1)/\(count)").font(.footnote.monospaced()).foregroundStyle(Theme.text3)
                .contentTransition(.numericText())
            Spacer(minLength: 6)
            if item.isIdeaCard {
                // An idea card belongs to no project: its idea instead (no ⋯: no Reply, no Session to open).
                if showsProject {
                    HStack(spacing: 6) {
                        Image(systemName: "lightbulb.fill").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.needsText)
                        Text(item.cardIdeaId.flatMap(store.idea)?.name ?? IdeaCards.ideaName(item) ?? "Idea")
                            .font(.footnote.weight(.medium)).foregroundStyle(Theme.text2).lineLimit(1)
                    }
                    .padding(.trailing, 8)
                }
            } else if item.workspaceId == Supervisor.id {
                // The Supervisor's own card: no project, no Session to open, and the server doesn't snooze it. Its chat is
                // under the deck, where a reply goes.
                if showsProject {
                    HStack(spacing: 6) {
                        Image(systemName: "sparkles").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.needsText)
                        Text("Supervisor").font(.footnote.weight(.medium)).foregroundStyle(Theme.text2).lineLimit(1)
                    }
                    .padding(.trailing, 8)
                }
            } else {
            if showsProject, let ws = store.workspace(item.workspaceId) {
                HStack(spacing: 6) {
                    ProjectIcon(name: ws.displayName, imageURL: ws.logoURL, ground: ws.logo?.ground, size: 18)
                    Text(ws.displayName).font(.footnote.weight(.medium)).foregroundStyle(Theme.text2).lineLimit(1)
                }
            }
            // Snooze: 1 hour … next week, or a custom time (SnoozeViews.swift).
            SnoozeButton(item: item, custom: $snoozeCustom)
            Menu {
                Button("Reply", systemImage: "arrowshape.turn.up.left", action: reply)
                Button(item.closedId != nil ? "Open its transcript" : item.orchestratorId == nil ? "Open the chat" : "Open its Session", systemImage: "arrow.up.forward.square", action: open)
                if let url = item.pr.flatMap({ URL(string: $0.url) }) {
                    Link(destination: url) { Label("Open the pull request", systemImage: "arrow.triangle.pull") }
                }
                Menu("Snooze", systemImage: "clock") { SnoozeMenuItems(item: item, custom: $snoozeCustom) }
                if item.kind == .report {
                    Button("Dismiss", systemImage: "xmark", action: dismiss)
                }
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text2)
                    .frame(width: 32, height: 28).contentShape(Rectangle())
            }
            .accessibilityLabel("More")
            }
        }
        .frame(minHeight: 28)
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 8)
    }

    /// The kind in its colour ("Review", "Ember asks", "Answer"), then the Session.
    private func kindLine(session: String?) -> some View {
        HStack(spacing: 6) {
            // A terminal prompt: "Stuck on a prompt" (who is asking is the card's first line); an idea card: its item.
            Label(item.screenPrompt != nil ? (item.isIdeaCard ? "Idea · stuck on a prompt" : "Stuck on a prompt")
                  : item.isIdeaCard ? "Idea · " + IdeaCards.itemLabel(item.ideaItem ?? "") : Self.kindLabel(item),
                  systemImage: item.screenPrompt != nil ? "terminal" : item.isIdeaCard ? "lightbulb.fill" : InboxRow.icon(item.kind))
                .font(.footnote.weight(.semibold)).foregroundStyle(InboxRow.color(item.kind))
                .labelStyle(.titleAndIcon)
            if let session, item.kind != .blocked {
                Text("·").foregroundStyle(Theme.text3)
                Text(session).font(.footnote).foregroundStyle(Theme.text2).lineLimit(1)
            }
        }
    }

    /// Aqua: Open is the one button that answers, so it is the aqua capsule; Reply and Dismiss are outlined.
    private var footer: some View {
        HStack(spacing: 8) {
            Button("Reply", action: reply).buttonStyle(OutlineCapsuleButtonStyle(height: 34))
            if item.kind == .report {
                // An agent's feedback report is informational: clear it here (it also clears itself once its fix lands).
                Button("Dismiss", action: dismiss).buttonStyle(OutlineCapsuleButtonStyle(height: 34))
            }
            Spacer(minLength: 0)
            if let url = item.pr.flatMap({ URL(string: $0.url) }) {
                Link(destination: url) { Label("PR", systemImage: "arrow.up.right").font(.subheadline.weight(.semibold)) }
                    .tint(Theme.accent).padding(.horizontal, 6)
            }
            Button("Open", action: open).buttonStyle(AnswerButtonStyle(height: 34))
        }
        .padding(.horizontal, 14).padding(.bottom, 14)
    }

    /// An idea card's footer: Open idea pushes its page (`OverviewRoute.idea`: the Overview's stack, or the inbox sheet's).
    private func ideaFooter(_ id: String) -> some View {
        HStack(spacing: 8) {
            Spacer(minLength: 0)
            NavigationLink(value: OverviewRoute.idea(id)) { Text("Open idea") }
                .buttonStyle(AnswerButtonStyle(height: 34))
        }
        .padding(.horizontal, 14).padding(.bottom, 14)
    }

    private func open() { tapped += 1; onOpen() }
    private func reply() { tapped += 1; onReply() }
    private func dismiss() { tapped += 1; Task { await store.dismissSettled(item) } }

    /// The Mac card's title: a `blocked` item's question without its "<Session>: " prefix, an outcome's Session name
    /// after its "Review plan: " label, else the item's title.
    static func title(_ item: AttentionItem, session: String?) -> String {
        if item.delivery != nil, item.chat == nil, let r = item.title.range(of: ": ") { return String(item.title[r.upperBound...]) }
        if item.kind == .pr, item.title.hasPrefix("Review ") { return String(item.title.dropFirst("Review ".count)) }
        // A `done` item's title ("<Session> is asking you"), as on the Mac: `InboxRow.reason` would put the summary's
        // first line here, and the card shows that summary right under it, so it read twice.
        if item.kind == .done { return InboxRow.reason(item, session: session, summaryForDone: false) }
        return InboxRow.reason(item, session: session)
    }

    /// The Mac card's kind label, at phone length.
    static func kindLabel(_ item: AttentionItem) -> String {
        let base = baseKindLabel(item)
        return item.woke == true ? "\(base) · New" : base
    }

    private static func baseKindLabel(_ item: AttentionItem) -> String {
        switch item.kind {
        case .approval: return item.chat?.isDecision == true ? "Decide" : "Workspace agent asks"
        case .blocked:
            if item.secret != nil { return "API key requested" }
            return item.title.split(separator: ":").first.map { "\($0) asks" } ?? "Blocked"
        case .pr: return "Review"
        case .done: return "Done"
        case .plan: return "Review plan"
        case .ops: return item.delivery?.command != nil ? "Needs you to act" : "Ops result"
        case .answer: return "Answer"
        case .system: return "This Mac"
        case .report: return "Agent feedback"
        case .unknown: return "Needs you"
        }
    }
}

/// An idea card's choices (#90), like the Mac's `IdeaCardChoices`: one stacked button per option (a logo pick, Re-roll,
/// Approve, Start…), answered with `POST /api/ideas/:id/answer` through `MobileStore.answerIdea`. Redirect — and Request
/// changes on the logo pick — asks for a note first (an alert, as the outcome card's Request changes does) and answers
/// `redirect` with it.
struct IdeaCardChoices: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    @State private var sending: String?
    @State private var noting = false
    @State private var note = ""
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let failure {
                Label(failure, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Theme.destructive)
                    .motionTransition(Motion.item)
            }
            ForEach(Array(item.options.enumerated()), id: \.offset) { i, opt in
                Button {
                    if IdeaCards.needsNote(opt.key) { noting = true } else { send(opt.key) }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            if sending == opt.key { ProgressView().controlSize(.mini) }
                            Text(opt.label).font(.subheadline.weight(.semibold))
                        }
                        if let d = opt.description, !d.isEmpty {
                            Text(d).font(.caption).foregroundStyle(i == 0 ? Theme.text2 : Theme.text3).lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.text)
                .disabled(sending != nil)
            }
            // The logo pick has no Redirect option: its free-text redirect is the card's Request changes.
            if !item.options.contains(where: { IdeaCards.needsNote($0.key) }), item.actions.contains("request-changes") {
                Button(IdeaCards.noteLabel(item)) { noting = true }
                    .buttonStyle(OutlineCapsuleButtonStyle(height: 32))
                    .disabled(sending != nil)
            }
        }
        .motion(value: failure)
        .motion(Motion.quick, value: sending)
        .alert("What should change?", isPresented: $noting) {
            TextField(item.ideaItem == "brand" ? "Your note on the logos" : "Your note to the planning agent", text: $note, axis: .vertical)
            Button("Cancel", role: .cancel) { noting = false }
            Button("Send") { send(IdeaCards.redirect, note: note) }
                .disabled(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func send(_ choice: String, note: String? = nil) {
        guard sending == nil else { return }
        sending = choice
        failure = nil
        Task {
            failure = await store.answerIdea(item, choice: choice, note: note)
            sending = nil
            if failure == nil { self.note = "" }
        }
    }
}

/// The PR on a card, like the Mac's `PRMiniCard`: title, repo#number, +/−, checks. Tap opens it in the browser.
struct PRSummary: View {
    let pr: AttentionPr

    var body: some View {
        let link = URL(string: pr.url)
        VStack(alignment: .leading, spacing: 4) {
            Text(pr.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2)
            HStack(spacing: 8) {
                Image(systemName: pr.state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(pr.state == "draft" ? Theme.text3 : pr.state == "merged" ? Theme.review : Theme.done)
                // The repo gives way before the number does.
                if let repo = pr.repo { Text(repo).font(.footnote.monospaced()).foregroundStyle(Theme.text2).lineLimit(1) }
                if let n = pr.number { Text("#\(n)").font(.footnote.monospaced()).foregroundStyle(Theme.text2).fixedSize() }
                if let a = pr.additions { Text("+\(a)").font(.footnote.weight(.medium)).foregroundStyle(Theme.done).fixedSize() }
                if let d = pr.deletions { Text("−\(d)").font(.footnote.weight(.medium)).foregroundStyle(Theme.destructive).fixedSize() }
                Spacer(minLength: 0)
                if let checks = pr.checks {
                    Label(checks.capitalized, systemImage: checks == "passing" ? "checkmark.circle.fill" : checks == "failing" ? "xmark.circle.fill" : "clock")
                        .font(.caption.weight(.medium)).labelStyle(.titleAndIcon)
                        .foregroundStyle(checks == "passing" ? Theme.done : checks == "failing" ? Theme.destructive : Theme.text3)
                }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture { if let link { UIApplication.shared.open(link) } }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(link == nil ? [] : .isLink)
    }
}

/// The items one card at a time, swiped sideways (snapping to whole cards), with a "‹ 3 / 8 ›" pager above them. A light haptic
/// on each page change; the card adds one on Open / Reply. The deck is as tall as its tallest card, cards top-aligned.
/// Each card rests on the field's leading margin with the next one peeking in on the right, and nothing draws past the deck.
/// Aqua: the deck always sits on the aqua field (`NeedsField`), so its pager and its queue are drawn in `onNeeds`.
/// `showsQueue` adds the queue under the card, as in the Mac's column: up to `queueLimit` items as one line each
/// (title, how long it has waited), the one on screen marked; tapping a line swipes the deck to that card.
/// Which card a `NeedsYouDeck` is on, shared with a pager drawn outside it (`DeckPager`, on the aqua field's header line).
@MainActor @Observable final class DeckPosition {
    /// The card on screen, written by the deck.
    fileprivate(set) var current: String?
    /// The card a pager's arrow asked for; the deck swipes to it and clears this.
    fileprivate(set) var target: String?
    /// Whether the card on screen is scrolled to its top (only measured with `fillsHeight`): the Inbox sheet may be pulled
    /// down only then.
    fileprivate(set) var atTop = true
}

/// "‹ 3 / 8 ›": the arrows swipe to the neighbour, and the swipe itself stays. Drawn in `onNeeds` on the aqua field:
/// above the cards by the deck itself, or on the field's header line (`position` given to the deck, `compact`).
struct DeckPager: View {
    let items: [AttentionItem]
    let current: String?
    /// On a shared line: narrower arrows, no Spacer.
    var compact = false
    /// False where the line is too narrow for the numbers: only the arrows.
    var showsCount = true
    var go: (String) -> Void
    /// Drawn on paper (the Supervisor segment's header) instead of the aqua field.
    @Environment(\.needsOnPaper) private var onPaper

    init(items: [AttentionItem], current: String?, go: @escaping (String) -> Void) {
        self.items = items
        self.current = current
        self.go = go
    }

    init(items: [AttentionItem], position: DeckPosition, showsCount: Bool = true) {
        self.items = items
        self.current = position.current
        self.compact = true
        self.showsCount = showsCount
        self.go = { position.target = $0 }
    }

    var body: some View {
        let i = items.firstIndex { $0.id == current } ?? 0
        HStack(spacing: 0) {
            if !compact { Spacer(minLength: 0) }
            step(i - 1, "chevron.left", "Previous card")
            if showsCount {
                Text("\(i + 1) / \(items.count)").font(.subheadline.weight(.semibold).monospacedDigit())
                    .lineLimit(1).fixedSize()
                    .contentTransition(.numericText(value: Double(i)))
                    .accessibilityLabel("Card \(i + 1) of \(items.count)")
            }
            step(i + 1, "chevron.right", "Next card")
        }
        .foregroundStyle(onPaper ? Theme.text : Theme.onNeeds)
        .padding(.vertical, -8)
        .motion(Motion.quick, value: i)
    }

    private func step(_ to: Int, _ symbol: String, _ label: String) -> some View {
        Button {
            guard items.indices.contains(to) else { return }
            go(items[to].id)
        } label: {
            Image(systemName: symbol).font(.system(size: 14, weight: .semibold))
                .frame(width: compact ? 32 : 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(PressFadeButtonStyle())
        .disabled(!items.indices.contains(to))
        .opacity(items.indices.contains(to) ? 1 : 0.35)
        .accessibilityLabel(label)
    }
}

struct NeedsYouDeck: View {
    @Environment(MobileStore.self) private var store
    let items: [AttentionItem]
    var showsProject = false
    /// A tapped notification's card: the deck swipes to it on appear and outlines it for a moment.
    var focusId: String? = nil
    /// Called with the project to show after Open or Reply (a sheet's owner selects it and closes the sheet).
    var onGo: (String) -> Void = { _ in }
    /// The queue under the card (the Overview's Standup page and a Workspace's Todo).
    var showsQueue = false
    /// Given when the pager sits on the field's header line (`DeckPager(items:position:)`): the deck draws none itself.
    var position: DeckPosition? = nil
    /// The most the deck may take on a page that doesn't scroll (the Supervisor segment): a taller card scrolls
    /// vertically inside it. Nil: as tall as the card, and the page scrolls.
    var maxHeight: CGFloat? = nil
    /// With `maxHeight`: the deck itself is exactly that tall (the Inbox sheet) and every card hugs its content, top-aligned,
    /// up to that height: a short card leaves the field's aqua under it, a taller one scrolls inside its page. The deck's
    /// height never follows the card on screen, so a swipe between cards of different heights has nothing to resize.
    /// `position.atTop` says when the card on screen is at its top (a card that fits always is).
    var fillsHeight = false
    static let queueLimit = 5
    /// Each card's measured height, so the deck is as tall as the card on screen (and animates as you swipe).
    @State private var heights: [String: CGFloat] = [:]
    /// Each card's left edge in the deck, measured. The card on screen is the one nearest 0. Not `scrollPosition(id:)`:
    /// opened on the Overview it reported the last card while the first was showing, so the dots and the deck's height
    /// followed the wrong card (the dots landed on top of it).
    @State private var lefts: [String: CGFloat] = [:]
    /// Each page's content top in its own vertical scroll (`fillsHeight`): 0 at rest, negative scrolled, positive pulled.
    @State private var tops: [String: CGFloat] = [:]
    /// The deck's width, measured, and each card's from it. Not `containerRelativeFrame`: the first layout runs before the
    /// page has its width, which gave the cards a negative one, and the animation out of it left the first card drawn off
    /// its place (Standup opened with it 14 pt, or most of the screen, too far right).
    @State private var width: CGFloat = 0
    private var cardWidth: CGFloat { max(0, width - Self.margin - trailingMargin) }
    /// The card outlined right now (`focusId`, until the outline fades).
    @State private var flashing: String?

    private var current: String? {
        items.min { abs((lefts[$0.id] ?? .infinity) - Self.margin) < abs((lefts[$1.id] ?? .infinity) - Self.margin) }?.id ?? items.first?.id
    }

    /// The aqua field's side margin: the deck runs edge to edge across the field and each card rests on this margin.
    static let margin = Theme.Space.margin
    /// How much of the next card shows on the right (past the margin, less the gap), so the deck reads as a row that
    /// starts at the left.
    static let peek: CGFloat = 20
    /// The space after the card on screen: the margin, plus the peek when there is a next card. The same for every card
    /// (the last one too), so each one rests on the leading margin, never centred.
    private var trailingMargin: CGFloat { items.count > 1 ? Self.margin + Self.peek : Self.margin }

    var body: some View {
        ScrollViewReader { proxy in
            VStack(spacing: 10) {
                if items.count > 1, position == nil { pager(proxy).motionTransition(Motion.item) }
                ScrollView(.horizontal) {
                    // Not lazy: a lazy stack measured only the card on screen, so a taller card further on spilled out of
                    // the deck over what's under it. There are only ever a few cards.
                    // The gap is the margin: the card before the one on screen ends exactly at the field's edge, so no
                    // sliver of it shows on the left.
                    HStack(alignment: .top, spacing: Self.margin) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                            fitted(item, index: i) {
                                AttentionCard(item: item, index: i, count: items.count, showsProject: showsProject) {
                                    store.jump(to: item)
                                    onGo(item.workspaceId)
                                } onReply: {
                                    store.reply(to: item)
                                    onGo(item.workspaceId)
                                }
                                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[item.id] = $0 }
                            }
                            .overlay {
                                RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
                                    .strokeBorder(Theme.accent, lineWidth: 2)
                                    .opacity(flashing == item.id ? 1 : 0)
                                    .allowsHitTesting(false)
                            }
                            .frame(width: cardWidth)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named("needsYouDeck")).minX } action: { lefts[item.id] = $0 }
                            .id(item.id)
                            .motionTransition(Motion.item)
                        }
                    }
                    // A card answered (here or on the Mac) leaves, and the next one slides into its place.
                    .motion(value: items.map(\.id))
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned)
                // Edge to edge across the aqua field, each card resting on its leading margin with the next one peeking
                // in on the right. Clipped to the field: cards used to draw past the deck (slivers at both edges, cut off
                // at the field's edge, and a taller card's foot beside the queue under it).
                .contentMargins(.leading, Self.margin, for: .scrollContent)
                .contentMargins(.trailing, trailingMargin, for: .scrollContent)
                // On the scroll view itself (before the padding): a card at rest is at `margin` here.
                .coordinateSpace(name: "needsYouDeck")
                .scrollIndicators(.hidden)
                // The card on screen sets the height; until it's measured, the tallest card does (the stack's own height).
                .frame(height: fillsHeight ? maxHeight : current.flatMap(shownHeight), alignment: .top)
                // A taller card next to it stops at the deck's foot instead of drawing over what's under it. Clipped
                // before the padding, so the clip is the field's full width.
                .clipped()
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
                .padding(.horizontal, -Self.margin)
                .motion(value: current)
                .sensoryFeedback(.selection, trigger: current)
                if showsQueue, items.count > 1 { queue(proxy).motionTransition(Motion.item) }
            }
            .motion(value: items.count > 1)
            .onChange(of: current, initial: true) { _, id in position?.current = id }
            .onChange(of: position?.target) { _, id in
                guard let id else { return }
                position?.target = nil
                withAnimation(Motion.page) { proxy.scrollTo(id, anchor: .leading) }
            }
            // An item that's gone (decided on the Mac) shouldn't leave the deck on nothing.
            // (`current` falls back to the first card; here only the gone cards' measurements are dropped.)
            .onChange(of: items.map(\.id), initial: true) { _, ids in
                lefts = lefts.filter { ids.contains($0.key) }
                heights = heights.filter { ids.contains($0.key) }
                tops = tops.filter { ids.contains($0.key) }
            }
            .onChange(of: current.flatMap { tops[$0] } ?? 0, initial: true) { _, top in
                if fillsHeight { position?.atTop = top >= -1 }
            }
            // A card that fits has nothing to scroll: at its top however its measurement reads (a pulled-in bounce, or none yet).
            .onChange(of: current.flatMap { id in heights[id].map { $0 < (maxHeight ?? 0) } } ?? true, initial: true) { _, fits in
                if fillsHeight, fits { position?.atTop = true }
            }
            // A tapped notification: once the cards are laid out (the sheet is still sliding up), swipe to it and outline it.
            .task(id: focusId) {
                guard let focusId, items.contains(where: { $0.id == focusId }) else { return }
                try? await Task.sleep(for: .milliseconds(350))
                withAnimation(Motion.page) { proxy.scrollTo(focusId, anchor: .leading) }
                withAnimation(Motion.standard) { flashing = focusId }
                try? await Task.sleep(for: .seconds(2.4))
                withAnimation(Motion.page) { flashing = nil }
            }
        }
    }

    /// A card's height in the deck: its own, up to `maxHeight`.
    private func shownHeight(_ id: String) -> CGFloat? {
        guard let maxHeight else { return heights[id] }
        return min(heights[id] ?? maxHeight, maxHeight)
    }

    /// With a `maxHeight`, the card in a vertical scroll of its shown height (one that fits doesn't bounce, so a drag on
    /// it only turns the page); without, the card as it is.
    @ViewBuilder private func fitted(_ item: AttentionItem, index: Int, @ViewBuilder card: () -> some View) -> some View {
        if maxHeight != nil {
            ScrollView(.vertical) {
                card()
                    // The content's top in the scroll view: the Inbox sheet's pull-down gate (iOS 17: no scroll geometry API).
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named("needsYouPage-\(item.id)")).minY } action: { if fillsHeight { tops[item.id] = $0 } }
            }
                .coordinateSpace(name: "needsYouPage-\(item.id)")
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicatorsFlash(trigger: current == item.id)
                .frame(height: shownHeight(item.id))
                .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
                // UI tests read each page's height (hugging its card) through this.
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier(fillsHeight ? "inboxPage-\(index)" : "needsYouPage")
        } else {
            card()
        }
    }

    /// The queue: one line per waiting item (the first `queueLimit`), the card on screen in bold with a dot.
    private func queue(_ proxy: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(items.prefix(Self.queueLimit)) { item in
                let on = item.id == current
                Rectangle().fill(Theme.onNeedsLine).frame(height: Theme.hairline)
                Button {
                    withAnimation(Motion.page) { proxy.scrollTo(item.id, anchor: .leading) }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Circle().fill(Theme.onNeeds).frame(width: 6, height: 6).opacity(on ? 1 : 0)
                            .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 3 }
                        Text(Self.queueTitle(item, store: store))
                            .font(.subheadline.weight(on ? .semibold : .medium)).foregroundStyle(Theme.onNeeds)
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Text(Date(timeIntervalSince1970: item.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                            .font(.caption.monospaced()).foregroundStyle(Theme.onNeedsMuted).lineLimit(1)
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityHint("Shows its card")
                .motionTransition(Motion.item)
            }
            if items.count > Self.queueLimit {
                Rectangle().fill(Theme.onNeedsLine).frame(height: Theme.hairline)
                Text("\(items.count - Self.queueLimit) more")
                    .font(.footnote).foregroundStyle(Theme.onNeedsMuted)
                    .contentTransition(.numericText())
                    .padding(.top, 10)
            }
        }
        .motion(Motion.quick, value: current)
    }

    /// A queue line's text: what the card's own title says.
    static func queueTitle(_ item: AttentionItem, store: MobileStore) -> String {
        if let sp = item.screenPrompt { return sp.question ?? "Waiting on something in its terminal" }
        if item.isIdeaCard { return IdeaCards.displayTitle(item, ideaName: item.cardIdeaId.flatMap(store.idea)?.name) }
        return AttentionCard.title(item, session: store.sessionName(item))
    }

    /// "‹ 3 / 8 ›", top right above the card as on the Mac's Needs-you field: the arrows swipe to the neighbour, and the
    /// swipe itself stays. Drawn in `onNeeds` on the aqua field.
    private func pager(_ proxy: ScrollViewProxy) -> some View {
        DeckPager(items: items, current: current) { id in
            withAnimation(Motion.page) { proxy.scrollTo(id, anchor: .leading) }
        }
    }
}
