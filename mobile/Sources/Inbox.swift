import SwiftUI

/// "Needs you" on the phone: the Mac's attention feed (`AttentionItem`, `GET /api/workspaces/:id/attention` plus the
/// `attention` event) across every project. The bar's first tile (`OverviewTile`) opens the Overview page, whose
/// "Needs you" section shows the newest and pushes `InboxView` for all of them ("See all"); a project page's
/// `NeedsYouStrip` opens it filtered to that project. Dismiss and answering a prompt stay on the Mac (not on the
/// LAN allowlist); a card's PR merges from the card (`CardMergeRow`, two taps); a delivered plan/ops/answer card's decision (Approve / Request changes, Done / Retry, Got it) works
/// here too (`OutcomeRowDetail`, Outcome.swift). Open jumps to the item; Reply opens the project's Chat with the Session
/// mentioned, and the Workspace agent passes the answer on. Cards from the Workspace agent's chat (ChatCards.swift):
/// an answer (or a burst of them) with Got it, and a decision whose quick replies go out as a tagged chat message.

/// Where the inbox sends a project page: which view, and (in Todo) which Session to scroll to.
struct InboxFocus: Equatable {
    var workspaceId: String
    var orchestratorId: String?
    var mode: ProjectMode
    /// A closed Session (`ClosedSession.id`): the project page pushes its transcript (`ProjectRoute.closed`).
    var closedId: String? = nil
    /// A fresh value per tap, so tapping the same item twice still moves.
    var token = UUID()

    init(workspaceId: String, orchestratorId: String?, mode: ProjectMode, closedId: String? = nil) {
        self.workspaceId = workspaceId
        self.orchestratorId = orchestratorId
        self.mode = mode
        self.closedId = closedId
    }

    /// A Session's item opens Todo on that Session; the Workspace agent's own approval (no Session) opens Chat.
    /// One whose Session closed (`closedId`) opens its transcript; the server never sends a closed tab's id (card-targets.ts).
    init(_ item: AttentionItem) {
        if let closedId = item.closedId {
            self.init(workspaceId: item.workspaceId, orchestratorId: nil, mode: .todo, closedId: closedId)
        } else {
            self.init(workspaceId: item.workspaceId, orchestratorId: item.orchestratorId, mode: item.orchestratorId == nil ? .chat : .todo)
        }
    }
}

/// Everything waiting on the user, grouped by project (the project with the newest item first), newest first within
/// each. `workspaceId` narrows it to one project (the project page's strip).
struct InboxView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var workspaceId: String?
    /// Shows "Done" (as a sheet). Pushed from the Overview's "See all" it is a plain back-navigable page.
    var closable = true
    /// Called with the project to show after Open or Reply (the sheet's owner selects it and closes the sheet).
    var onGo: (String) -> Void
    /// ⋯ → Cleared pushes `ClearedList`.
    @State private var showCleared = false

    var body: some View {
        let groups = Self.groups(store, only: workspaceId)
        // The idea checklist's cards (#90) belong to no project: their own group, in the all-projects inbox only.
        let ideaCards = workspaceId == nil ? store.ideaCards : []
        // And the Supervisor's own cards (T9), the same.
        let supervisorCards = workspaceId == nil ? store.supervisorCards : []
        let total = groups.reduce(0) { $0 + $1.items.count } + ideaCards.count + supervisorCards.count
        // The bar's buttons: on the aqua (a fixed light colour) they take its ink, not the accent, which is white in dark mode.
        let barInk = total > 0 ? Theme.onNeeds : Theme.accent
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                if groups.isEmpty && ideaCards.isEmpty && supervisorCards.isEmpty {
                    ContentUnavailableView("Nothing needs you", systemImage: "checkmark.circle",
                                           description: Text("Questions, PRs to review and blocked Sessions show up here."))
                        .padding(.top, 40)
                        .motionTransition(Motion.item)
                } else {
                    // Aqua: everything that waits on you sits on the aqua field, edge to edge, under its count; each
                    // group (the Supervisor, Ideas, a project) is a headed deck of paper cards on it.
                    NeedsField(count: total) {
                        if !supervisorCards.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                NeedsFieldGroupHeader(title: "Supervisor", count: supervisorCards.count) {
                                    Image(systemName: "sparkles").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.onNeeds)
                                        .frame(width: 22, height: 22)
                                }
                                NeedsYouDeck(items: supervisorCards, onGo: onGo)
                            }
                            .motionTransition(Motion.item)
                        }
                        if !ideaCards.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                NeedsFieldGroupHeader(title: "Ideas", count: ideaCards.count) {
                                    Image(systemName: "lightbulb.fill").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.onNeeds)
                                        .frame(width: 22, height: 22)
                                }
                                NeedsYouDeck(items: ideaCards, onGo: onGo)
                            }
                            .motionTransition(Motion.item)
                        }
                        ForEach(groups, id: \.workspace.id) { g in
                            VStack(alignment: .leading, spacing: 8) {
                                if workspaceId == nil {
                                    NeedsFieldGroupHeader(title: g.workspace.displayName, count: g.items.count) {
                                        ProjectIcon(name: g.workspace.displayName, imageURL: g.workspace.logoURL, ground: g.workspace.logo?.ground, size: 22)
                                    }
                                }
                                // The Mac's card, one at a time, swiped sideways (AttentionCard.swift).
                                NeedsYouDeck(items: g.items, onGo: onGo)
                            }
                            .motionTransition(Motion.item)
                        }
                    }
                    .motionTransition(Motion.item)
                }
                VStack(alignment: .leading, spacing: 22) {
                    // Cards an agent is fixing (RecoveryViews.swift).
                    RecoveringSection(workspaceId: workspaceId, showsProject: workspaceId == nil)
                    // Snoozed cards, folded (SnoozeViews.swift).
                    SnoozedSection(workspaceId: workspaceId, showsProject: workspaceId == nil)
                }
                .padding(.horizontal, Theme.Space.margin)
            }
            .padding(.bottom, 12)
            // Groups come and go as cards are answered here or on the Mac.
            .motion(value: groups.map(\.workspace.id))
            .motion(value: total == 0)
        }
        // Aqua fills the whole page, behind the home indicator and the bounce too, so short content leaves no gap.
        .background { (total > 0 ? Theme.needs : Theme.sheet).ignoresSafeArea() }
        // Aqua is the same light colour in dark mode, so the bar over it is a light bar: dark title and back arrow.
        .toolbarBackground(total > 0 ? Theme.needs : Theme.sheet, for: .navigationBar)
        .toolbarBackground(total > 0 ? Visibility.visible : Visibility.automatic, for: .navigationBar)
        .toolbarColorScheme(total > 0 ? ColorScheme.light : nil, for: .navigationBar)
        .navigationTitle(workspaceId.flatMap { store.workspace($0)?.displayName }.map { "Inbox · \($0)" } ?? "Inbox")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if closable { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() }.tint(barInk) } }
            // Cards the server cleared by itself: a menu item, not a row on the page (ClearedViews.swift).
            if !store.clearedItems(workspaceId).isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Cleared (\(store.clearedItems(workspaceId).count))", systemImage: "checkmark.circle") { showCleared = true }
                    } label: { Image(systemName: "ellipsis.circle") }
                    .tint(barInk)
                    .accessibilityLabel("More")
                }
            }
        }
        .navigationDestination(isPresented: $showCleared) {
            ClearedList(workspaceId: workspaceId, showsProject: workspaceId == nil)
        }
        // An idea card's Open idea pushes `OverviewRoute.idea`: the Overview's stack has the destination; this sheet's
        // own stack needs it too.
        .modifier(IdeaRouteDestination(enabled: closable))
    }

    struct Group { var workspace: Workspace; var items: [AttentionItem] }

    static func groups(_ store: MobileStore, only: String?) -> [Group] {
        store.workspaces
            .filter { only == nil || $0.id == only }
            .map { Group(workspace: $0, items: store.needsYou($0.id)) }
            .filter { !$0.items.isEmpty }
            .sorted { ($0.items.first?.at ?? 0) > ($1.items.first?.at ?? 0) }
    }
}

/// `OverviewRoute.idea` in a stack that isn't the Overview's (the inbox sheet), so an idea card's Open idea lands.
struct IdeaRouteDestination: ViewModifier {
    var enabled: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.navigationDestination(for: OverviewRoute.self) { route in
                if case .idea(let id) = route { IdeaPage(ideaId: id) }
            }
        } else {
            content
        }
    }
}

/// The Overview's one quiet line when nothing waits. It opens the inbox: with no "See all" to tap, this is the way to
/// the inbox's ⋯ → Cleared (what just cleared itself).
struct NothingNeedsYouRow: View {
    var padding: CGFloat = 14

    var body: some View {
        NavigationLink(value: OverviewRoute.needsYou) {
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle").foregroundStyle(Theme.done)
                Text("Nothing needs you right now.").font(.subheadline).foregroundStyle(Theme.text2)
                Spacer()
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text3)
            }
            .padding(padding)
            .card(radius: Theme.Radius.card)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressFadeButtonStyle())
        .accessibilityHint("Opens the Inbox")
    }
}

/// One item: kind icon, the Session chip (or "Workspace agent"), how long ago, a one-line reason, and Open / Reply.
struct InboxRow: View {
    let item: AttentionItem
    let session: String?
    var onOpen: () -> Void
    var onReply: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                // The kind sits on the header line, as on the Mac's card, rather than in its own column: the column
                // left a 26pt gutter down the whole row and cost the reason a third of a line.
                Image(systemName: Self.icon(item.kind))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Self.color(item.kind))
                Pill(text: session ?? "Workspace agent", color: Self.color(item.kind))
                if let pr = item.pr, let n = pr.number { Pill(text: "#\(n)", color: .secondary, systemImage: "arrow.triangle.pull") }
                Spacer(minLength: 8)
                Text(Date(timeIntervalSince1970: item.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    .font(.caption).foregroundStyle(Theme.text3)
            }
            Text(Self.reason(item, session: session))
                .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                // Two lines, like the Mac card's title: one cut a PR title to "Review Show images inline in the chat (Work…".
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            if let media = item.media, !media.isEmpty {
                CardMediaView(media: media)
            }
            if let prompt = item.prompt {
                // A Session's AskUserQuestion or permission, answered here (PendingPromptCard.swift).
                PendingPromptCard(prompt: prompt)
            } else if let secret = item.secret {
                // An agent's `request_secret`: a secure paste field (SecretRequestCard.swift).
                SecretRequestCard(request: secret).id(secret.id)
            } else if let d = item.delivery {
                OutcomeRowDetail(item: item, delivery: d)
            } else if let chat = item.chat, chat.isDecision {
                ChatDecisionRowDetail(item: item, chat: chat, onOpen: onOpen)
            } else {
                HStack(spacing: 8) {
                    Button("Open", action: onOpen).buttonStyle(CapsuleButtonStyle(filled: true, height: 32))
                    Button("Reply", action: onReply).buttonStyle(CapsuleButtonStyle(filled: false, height: 32))
                }
            }
        }
        .padding(.vertical, 12).padding(.horizontal, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { if item.delivery == nil && item.chat == nil && item.prompt == nil && item.secret == nil { onOpen() } }
        .accessibilityElement(children: item.delivery == nil && item.chat == nil && item.prompt == nil && item.secret == nil ? .combine : .contain)
        .accessibilityAction(named: "Reply", onReply)
    }

    /// One line on why it waits: the question (without the "<Session>: " prefix the chip already shows), the PR to review,
    /// or, for a Session that ended its turn asking something, the start of its question.
    /// `summaryForDone: false` keeps a `done` item's own title: for a card that shows the summary under it anyway.
    static func reason(_ item: AttentionItem, session: String?, summaryForDone: Bool = true) -> String {
        // A hook-held prompt: the question itself is in the card below (PendingPromptCard).
        if let p = item.prompt { return p.kind == .permission ? "Needs your permission" : "Asking you" }
        // An agent's `request_secret`: which key (the paste field is in the card below).
        if let s = item.secret { return "\(s.who) needs \(s.name)" }
        var title = item.title
        if let session, title.hasPrefix("\(session): ") { title.removeFirst(session.count + 2) }
        let summary = item.summary.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        switch item.kind {
        case .done: return summary.isEmpty || !summaryForDone ? title : summary
        case .pr, .plan, .ops, .answer: return title
        default: return title.isEmpty ? summary : title
        }
    }

    static func icon(_ kind: AttentionKind) -> String {
        switch kind {
        case .approval: return "hand.raised.fill"
        case .blocked: return "exclamationmark.bubble.fill"
        case .pr: return "arrow.triangle.pull"
        case .done: return "questionmark.bubble.fill"
        case .plan: return "doc.text.magnifyingglass"
        case .ops: return "terminal.fill"
        case .answer: return "text.bubble.fill"
        case .system: return "desktopcomputer"
        case .report: return "exclamationmark.megaphone.fill"
        case .unknown: return "circle.fill"
        }
    }

    static func color(_ kind: AttentionKind) -> Color {
        switch kind {
        case .pr, .plan: return Theme.review
        case .answer: return Theme.done
        // Aqua: as text on the page, "needs you" is `needsText` (the aqua fill fails contrast on paper).
        default: return Theme.needsText
        }
    }
}

/// An amber count on a project tile or the inbox tile, ringed in the bar's colour so it reads over the icon.
/// Aqua: the count is the aqua badge (`needs` fill, `onNeeds` digits), and it rolls when the number changes.
struct CountBadge: View {
    let count: Int
    var body: some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(.system(size: 11, weight: .bold).monospacedDigit())
            .foregroundStyle(Theme.onNeeds)
            .contentTransition(.numericText(value: Double(count)))
            .motion(Motion.quick, value: count)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(Theme.needs, in: Capsule())
            .overlay(Capsule().stroke(Theme.chrome, lineWidth: 2))
    }
}

/// A project page's compact "Needs you · N" strip; tap it for this project's items.
/// Aqua: the strip is a small aqua field of its own (a capsule, `onNeeds` on it): the one coloured thing on the page.
struct NeedsYouStrip: View {
    let count: Int
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text("\(count)").font(.subheadline.weight(.bold).monospacedDigit()).foregroundStyle(Theme.onNeeds)
                    .contentTransition(.numericText(value: Double(count)))
                Text(count == 1 ? "needs you" : "need you").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.onNeeds)
                Spacer(minLength: 8)
                Text("Show").font(.footnote.weight(.medium)).foregroundStyle(Theme.onNeedsMuted)
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.onNeedsMuted)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 36)
            .background(Theme.needs, in: Capsule())
            .contentShape(Capsule())
            .motion(Motion.quick, value: count)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Inbox, \(count). Show them")
    }
}

/// The aqua field (Aqua redesign): the one coloured surface in the app, and only for what needs you. A full-width
/// `Theme.needs` block with the count set large and "need you" beside it, as on the Mac's right column, then whatever
/// waits (a `NeedsYouDeck` of paper cards, the queue). Everything drawn on it uses `onNeeds` / `onNeedsMuted` /
/// `onNeedsLine`. It runs edge to edge: the caller gives it no side margin. When nothing needs you the caller leaves
/// the field out, so there is no aqua on screen.
/// `compact` is the short form (the Supervisor segment, above a chat): the count and "need you" on one line.
struct NeedsField<Trailing: View, Content: View>: View {
    let count: Int
    var compact = false
    @ViewBuilder var trailing: () -> Trailing
    @ViewBuilder var content: () -> Content

    init(count: Int, compact: Bool = false, @ViewBuilder trailing: @escaping () -> Trailing, @ViewBuilder content: @escaping () -> Content) {
        self.count = count
        self.compact = compact
        self.trailing = trailing
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 10 : 14) {
            HStack(alignment: .lastTextBaseline, spacing: compact ? 6 : 10) {
                HStack(alignment: .lastTextBaseline, spacing: compact ? 6 : 10) {
                    Text("\(count)")
                        .font(.system(size: compact ? 30 : 76, weight: .bold))
                        .tracking(compact ? -1.2 : -4)
                        .contentTransition(.numericText(value: Double(count)))
                    Text(compact ? (count == 1 ? "needs you" : "need you") : (count == 1 ? "needs\nyou" : "need\nyou"))
                        .font(compact ? .headline : .title2.weight(.bold))
                        .tracking(compact ? -0.2 : -0.6)
                        .lineSpacing(-4)
                        .fixedSize()
                }
                .fixedSize()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(count == 1 ? "1 needs you" : "\(count) need you")
                .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                trailing()
            }
            content()
        }
        .foregroundStyle(Theme.onNeeds)
        .padding(.horizontal, Theme.Space.margin)
        .padding(.top, compact ? 10 : 8).padding(.bottom, compact ? 12 : 18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.needs)
        .motion(value: count)
    }
}

extension NeedsField where Trailing == EmptyView {
    init(count: Int, compact: Bool = false, @ViewBuilder content: @escaping () -> Content) {
        self.init(count: count, compact: compact, trailing: { EmptyView() }, content: content)
    }
}

/// A group's heading on the aqua field ("Shephrd  3 waiting"), over a hairline, as in the Mac's Needs-you column.
struct NeedsFieldGroupHeader<Icon: View>: View {
    let title: String
    let count: Int
    @ViewBuilder var icon: () -> Icon

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                icon().alignmentGuide(.firstTextBaseline) { $0[.bottom] - 5 }
                Text(title).font(.headline.weight(.bold)).tracking(-0.3).foregroundStyle(Theme.onNeeds).lineLimit(1)
                Text("\(count) waiting").font(.footnote).foregroundStyle(Theme.onNeedsMuted)
                    .contentTransition(.numericText(value: Double(count)))
                Spacer(minLength: 0)
            }
            Rectangle().fill(Theme.onNeedsLine).frame(height: Theme.hairline)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A capsule button ON the aqua field: ink there is `onNeeds`, so the filled one is `onNeeds` with aqua text and the
/// plain one an `onNeedsLine` outline ("See all", "Cleared 50").
extension EnvironmentValues {
    /// The deck's header controls (`DeckPager`, `OnNeedsButtonStyle`) are drawn on paper, not on the aqua field.
    @Entry var needsOnPaper = false
}

struct OnNeedsButtonStyle: ButtonStyle {
    var filled = false
    var height: CGFloat = 32
    @Environment(\.needsOnPaper) private var onPaper
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 14)
            .frame(minHeight: height)
            .foregroundStyle(filled ? Theme.needs : (onPaper ? Theme.text : Theme.onNeeds))
            .background(filled ? Theme.onNeeds : .clear, in: Capsule())
            .overlay(Capsule().strokeBorder(filled ? .clear : (onPaper ? Theme.line : Theme.onNeedsLine), lineWidth: 1))
            .opacity(configuration.isPressed ? 0.7 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// The one button that answers, on a paper card inside the aqua field: an aqua capsule with `onNeeds` text (the
/// Mac card's "Reconnect"). The card's other buttons are outlined capsules (`OutlineCapsuleButtonStyle`).
struct AnswerButtonStyle: ButtonStyle {
    var height: CGFloat = 36
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 16)
            .frame(minHeight: height)
            .foregroundStyle(Theme.onNeeds)
            .background(Theme.needs, in: Capsule())
            .opacity(configuration.isPressed ? 0.75 : enabled ? 1 : 0.5)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// A secondary capsule on paper: a hairline outline and ink text (the mocks' "Refresh", "Dismiss", "Later").
struct OutlineCapsuleButtonStyle: ButtonStyle {
    var height: CGFloat = 36
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 14)
            .frame(minHeight: height)
            .foregroundStyle(enabled ? Theme.text : Theme.text3)
            .background(configuration.isPressed ? Theme.surface2 : .clear, in: Capsule())
            .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
            .animation(Motion.quick, value: configuration.isPressed)
    }
}
