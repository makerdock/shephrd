import SwiftUI

/// Cards from the Workspace agent's chat on the phone (server chat-cards.ts), mirroring the Mac's ChatCardViews.swift:
/// - `ChatRefRow`: the PRs, Sessions, artifacts and links an answer or decision mentions.
/// - `AnswerGroupRows`: several answers from one burst on one row (`item.group`), the first three shown; "Got it"
///   (`OutcomeRowDetail`) acknowledges all of them.
/// - `ChatDecisionRowDetail`: a decision the agent asked for, with its quick replies. A reply goes out as an ordinary
///   chat message tagged with the card (`POST /api/workspaces/:id/agent/messages`, already on the LAN allowlist), and the
///   server resolves the card when it arrives. No new route.

struct ChatRefRow: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    let refs: [ChatCardRef]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(refs, id: \.self) { ref in
                    Button { open(ref) } label: {
                        Pill(text: ref.label, color: ref.kind == "pr" ? Theme.review : .secondary, systemImage: Self.symbol(ref.kind))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func open(_ ref: ChatCardRef) {
        switch ref.kind {
        case "artifact": if let id = ref.id { Task { await store.openArtifact(id, workspaceId: workspaceId) } }
        case "session": if let id = ref.id { store.focus = InboxFocus(workspaceId: workspaceId, orchestratorId: id, mode: .todo) }
        default: if let u = ref.url.flatMap(URL.init(string:)) { UIApplication.shared.open(u) }
        }
    }

    static func symbol(_ kind: String) -> String {
        switch kind {
        case "pr": return "arrow.triangle.pull"
        case "session": return "square.stack"
        case "artifact": return "doc.richtext"
        default: return "link"
        }
    }
}

struct AnswerGroupRows: View {
    let item: AttentionItem
    let entries: [AttentionGroupEntry]
    @State private var expanded = false

    var body: some View {
        let shown = expanded ? entries : Array(entries.prefix(3))
        VStack(alignment: .leading, spacing: 10) {
            ForEach(shown) { e in
                VStack(alignment: .leading, spacing: 3) {
                    Text(e.title).font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.text)
                    Text(e.summary).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                    if !e.chat.refs.isEmpty { ChatRefRow(workspaceId: item.workspaceId, refs: e.chat.refs) }
                }
                .motionTransition(Motion.item)
            }
            if entries.count > 3 {
                Button(expanded ? "Show fewer" : "+\(entries.count - 3) more") { withAnimation(Motion.standard) { expanded.toggle() } }
                    .font(Theme.text(.footnote, .semibold)).tint(Theme.text2)
            }
        }
    }
}

struct ChatDecisionRowDetail: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionItem
    let chat: ChatQuestion
    /// Shows the two-line headline; off where the card already shows it (`AttentionCard`).
    var showsHeadline = true
    var onOpen: () -> Void
    @State private var sent: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // The context itself is under Details (`CardExtras`); the card shows its short headline.
            if showsHeadline, !item.cardHeadline.isEmpty {
                Text(item.cardHeadline).font(Theme.text(.subheadline)).foregroundStyle(Theme.text).lineLimit(3).fixedSize(horizontal: false, vertical: true)
            }
            if !chat.refs.isEmpty { ChatRefRow(workspaceId: item.workspaceId, refs: chat.refs) }
            CardExtras(item: item)
            // Wraps onto the next line rather than squeezing or clipping several choices on one row.
            FlowRow(spacing: 8) {
                // Only the headless Workspace agent takes chat messages from the phone; a herdr tab's decision opens it.
                if chat.anchor.paneId.hasPrefix("agent:") && !chat.choices.isEmpty {
                    ForEach(Array(chat.choices.enumerated()), id: \.offset) { i, c in
                        Button {
                            sent = i
                            Task { await store.quickReply(item, optionIndex: i) }
                        } label: { Text(c.label) }
                            // Aqua: the first choice is the one button that answers (the aqua fill); the rest are
                            // outlined capsules.
                            .buttonStyle(NeedsButtonStyle(answers: i == 0, height: 32))
                            .disabled(sent != nil)
                            .opacity(sent != nil && sent != i ? 0.45 : 1)
                    }
                } else {
                    Button("Open", action: onOpen).buttonStyle(NeedsButtonStyle(answers: true, height: 32))
                }
            }
            .motion(Motion.quick, value: sent)
        }
    }
}

/// The choices a Workspace agent message asks you to pick from (`ChatMessage.decision`), as buttons under it: the
/// recommended one first and filled, with its reason underneath. A tap sends it (`MobileStore.pick`), and the row
/// collapses to the pick, here and on the Mac; a pick on a card collapses it too. Typing your own answer still works.
struct DecisionChoices: View {
    @Environment(MobileStore.self) private var store
    let decision: MessageDecision
    let workspaceId: String
    var showQuestion = false

    var body: some View {
        let local = store.decisionPicks[decision.requestId]
        let chosen = decision.open ? local : decision.chosen ?? local
        // Aqua: an open decision is the aqua "ask" block (`askBlock`), its recommended choice the ink-on-aqua button;
        // once answered it folds to one quiet line on the page.
        VStack(alignment: .leading, spacing: 8) {
            if let chosen {
                if showQuestion {
                    Text(decision.question).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Label(chosen == "reply" ? "Answered in your own words" : decision.choices.first { $0.key == chosen }?.label ?? "Answered",
                      systemImage: "checkmark.circle.fill")
                    .font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).frame(minHeight: 32)
                    .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                    .motionTransition(Motion.item)
            } else if decision.open {
                VStack(alignment: .leading, spacing: 10) {
                    if showQuestion {
                        Text(decision.question).font(Theme.font(18, .bold)).tracking(-0.15)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    // Stacked on a phone: labels stay whole and every button is an easy target.
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(decision.choices, id: \.key) { c in
                            Button {
                                Task { await store.pick(c, in: decision, workspaceId: workspaceId) }
                            } label: {
                                HStack(spacing: 6) {
                                    if c.isRecommended { Image(systemName: "star.fill").font(Theme.text(.caption)) }
                                    Text(c.label)
                                }
                            }
                            .buttonStyle(AskButtonStyle(primary: c.isRecommended, height: 36))
                            .accessibilityHint(c.isRecommended ? "Recommended" : "")
                        }
                    }
                    if let why = decision.choices.first(where: \.isRecommended)?.description {
                        Label(why, systemImage: "star").font(Theme.text(.footnote)).foregroundStyle(Theme.onNeedsMuted)
                    }
                }
                .askBlock()
                .motionTransition(Motion.item)
            } else if showQuestion {
                Text(decision.question).font(Theme.text(.callout, .semibold)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .motion(value: chosen)
    }
}

// MARK: - The aqua "ask" block (Aqua redesign: `.ask` in design/redesign/mock/app.css)

/// Anything that asks you to decide (a held prompt, a terminal prompt, a secret request, an open decision) sits on the
/// aqua `Theme.needs` fill, radius 18, with `onNeeds` text. The fill is the same in light and dark, so the block pins
/// the light colour scheme inside it: system controls (a spinner, a cursor, a placeholder) then draw dark on the aqua.
struct AskBlock: ViewModifier {
    var padding: CGFloat = 16
    func body(content: Content) -> some View {
        content
            .foregroundStyle(Theme.onNeeds)
            .tint(Theme.onNeeds)
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.needs, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .environment(\.colorScheme, .light)
    }
}

extension View {
    /// Puts the view on the aqua "ask" block (`AskBlock`).
    func askBlock(padding: CGFloat = 16) -> some View { modifier(AskBlock(padding: padding)) }
}

/// A capsule button inside an `askBlock`: the primary one is `onNeeds` fill with aqua text (the mock's `.ask .go`),
/// the others are quiet `onNeedsMuted` text on a hairline (`.ask .alt`).
struct AskButtonStyle: ButtonStyle {
    var primary = true
    var height: CGFloat = 36
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.text(.subheadline, .semibold))
            .padding(.horizontal, primary ? 18 : 14)
            .frame(minHeight: height)
            .foregroundStyle(primary ? Theme.needs : Theme.onNeedsMuted)
            .background(primary ? Theme.onNeeds : Color.clear, in: Capsule())
            .overlay(Capsule().strokeBorder(primary ? Color.clear : Theme.onNeedsLine, lineWidth: 1))
            .contentShape(Capsule())
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.45)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// A capsule button on the page for something that waits on you: the one that answers is the aqua fill with `onNeeds`
/// text (the mock's `.btn.need`); any other is an outlined capsule (`.btn`).
struct NeedsButtonStyle: ButtonStyle {
    var answers = true
    var height: CGFloat = 36
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.text(.subheadline, .semibold))
            .padding(.horizontal, answers ? 16 : 13)
            .frame(minHeight: height)
            .foregroundStyle(answers ? Theme.onNeeds : Theme.text)
            .background(answers ? Theme.needs : Color.clear, in: Capsule())
            .overlay(Capsule().strokeBorder(answers ? Color.clear : Theme.line, lineWidth: 1))
            .contentShape(Capsule())
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.45)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// A small capsule label inside an `askBlock` (a tool's name, a question's header, a key's name): `onNeeds` text on a
/// hairline, since a status-tinted `Pill` would vanish on the aqua.
struct AskChip: View {
    let text: String
    var systemImage: String?
    var body: some View {
        HStack(spacing: 4) {
            if let systemImage { Image(systemName: systemImage).font(Theme.font(11, .semibold)) }
            Text(text).font(Theme.text(.caption, .semibold)).lineLimit(1).truncationMode(.middle)
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 22)
        .foregroundStyle(Theme.onNeeds)
        .overlay(Capsule().strokeBorder(Theme.onNeedsLine, lineWidth: 1))
    }
}
