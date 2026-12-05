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

    var body: some View {
        let groups = Self.groups(store, only: workspaceId)
        // The idea checklist's cards (#90) belong to no project: their own group, in the all-projects inbox only.
        let ideaCards = workspaceId == nil ? store.ideaCards : []
        // And the Supervisor's own cards (T9), the same.
        let supervisorCards = workspaceId == nil ? store.supervisorCards : []
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                if groups.isEmpty && ideaCards.isEmpty && supervisorCards.isEmpty {
                    ContentUnavailableView("Nothing needs you", systemImage: "checkmark.circle",
                                           description: Text("Questions, PRs to review and blocked Sessions show up here."))
                        .padding(.top, 40)
                }
                if !supervisorCards.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Image(systemName: "sparkles").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.needs)
                                .frame(width: 22, height: 22)
                                .background(Theme.needs.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            SectionHeader(title: "Supervisor", count: supervisorCards.count)
                        }
                        NeedsYouDeck(items: supervisorCards, onGo: onGo)
                    }
                }
                if !ideaCards.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Image(systemName: "lightbulb.fill").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.needs)
                                .frame(width: 22, height: 22)
                                .background(Theme.needs.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            SectionHeader(title: "Ideas", count: ideaCards.count)
                        }
                        NeedsYouDeck(items: ideaCards, onGo: onGo)
                    }
                }
                ForEach(groups, id: \.workspace.id) { g in
                    VStack(alignment: .leading, spacing: 8) {
                        if workspaceId == nil {
                            HStack(spacing: 8) {
                                ProjectIcon(name: g.workspace.displayName, imageURL: g.workspace.logoURL, ground: g.workspace.logo?.ground, size: 22)
                                SectionHeader(title: g.workspace.displayName, count: g.items.count)
                            }
                        }
                        // The Mac's card, one at a time, swiped sideways (AttentionCard.swift).
                        NeedsYouDeck(items: g.items, onGo: onGo)
                    }
                }
                // Cards an agent is fixing (RecoveryViews.swift).
                RecoveringSection(workspaceId: workspaceId, showsProject: workspaceId == nil)
                // Snoozed cards, folded (SnoozeViews.swift).
                SnoozedSection(workspaceId: workspaceId, showsProject: workspaceId == nil)
                ClearedSection(workspaceId: workspaceId, showsProject: workspaceId == nil)
                if !groups.isEmpty || !ideaCards.isEmpty || !supervisorCards.isEmpty {
                    Text("Dismiss and answering a prompt stay on your Mac. Merge a PR, and decide plans, ops results and answers, here.")
                        .font(.footnote).foregroundStyle(Theme.text3)
                        .frame(maxWidth: .infinity)
                }
            }
            .padding(.horizontal, Theme.Space.margin)
            .padding(.vertical, 12)
        }
        .background(Theme.sheet)
        .navigationTitle(workspaceId.flatMap { store.workspace($0)?.displayName }.map { "Needs you · \($0)" } ?? "Needs you")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if closable { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() }.tint(Theme.accent) } }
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
        default: return Theme.needs
        }
    }
}

/// An amber count on a project tile or the inbox tile, ringed in the bar's colour so it reads over the icon.
struct CountBadge: View {
    let count: Int
    var body: some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(.system(size: 11, weight: .bold).monospacedDigit())
            .foregroundStyle(Theme.onNeeds)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(Theme.needs, in: Capsule())
            .overlay(Capsule().stroke(Theme.chrome, lineWidth: 2))
    }
}

/// A project page's compact "Needs you · N" strip; tap it for this project's items.
struct NeedsYouStrip: View {
    let count: Int
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Circle().fill(Theme.needs).frame(width: 8, height: 8)
                Text("Needs you").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                Text("·").foregroundStyle(Theme.text3)
                Text("\(count)").font(.subheadline.weight(.semibold).monospacedDigit()).foregroundStyle(Theme.needs)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text3)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(Theme.needs.opacity(0.10), in: RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous).strokeBorder(Theme.needs.opacity(0.28), lineWidth: Theme.hairline))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Needs you, \(count). Show them")
    }
}
