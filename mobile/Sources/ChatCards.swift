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
                    Text(e.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                    Text(e.summary).font(.footnote).foregroundStyle(Theme.text2).lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                    if !e.chat.refs.isEmpty { ChatRefRow(workspaceId: item.workspaceId, refs: e.chat.refs) }
                }
            }
            if entries.count > 3 {
                Button(expanded ? "Show fewer" : "+\(entries.count - 3) more") { expanded.toggle() }
                    .font(.footnote.weight(.semibold)).tint(Theme.accent)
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
                Text(item.cardHeadline).font(.subheadline).foregroundStyle(Theme.text).lineLimit(3).fixedSize(horizontal: false, vertical: true)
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
                            .buttonStyle(CapsuleButtonStyle(filled: i == 0, height: 32))
                            .disabled(sent != nil)
                    }
                } else {
                    Button("Open", action: onOpen).buttonStyle(CapsuleButtonStyle(filled: true, height: 32))
                }
            }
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
        VStack(alignment: .leading, spacing: 8) {
            if showQuestion {
                Text(decision.question).font(.callout.weight(.semibold)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let chosen {
                Label(chosen == "reply" ? "Answered in your own words" : decision.choices.first { $0.key == chosen }?.label ?? "Answered",
                      systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).frame(minHeight: 32)
                    .background(Theme.surface2, in: Capsule())
            } else if decision.open {
                // Stacked on a phone: labels stay whole and every button is an easy target.
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(decision.choices, id: \.key) { c in
                        Button {
                            Task { await store.pick(c, in: decision, workspaceId: workspaceId) }
                        } label: {
                            HStack(spacing: 6) {
                                if c.isRecommended { Image(systemName: "star.fill").font(.caption) }
                                Text(c.label)
                            }
                        }
                        .buttonStyle(CapsuleButtonStyle(filled: c.isRecommended, height: 34))
                        .accessibilityHint(c.isRecommended ? "Recommended" : "")
                    }
                }
                if let why = decision.choices.first(where: \.isRecommended)?.description {
                    Label(why, systemImage: "star").font(.footnote).foregroundStyle(Theme.text3)
                }
            }
        }
    }
}
