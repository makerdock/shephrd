import SwiftUI

/// The choices an agent's message asks the user to pick from (`ChatMessage.decision`: the Workspace agent's
/// `ask_decision`, or a Session's `report_to_workspace` with `choices`), as buttons right under the bubble.
///
/// A button sends the choice to this same chat in the Reply format (`MessageDecision.reply`), which the server matches to
/// resolve the decision and its "Needs you" card; picking on the card resolves this one too (the server re-sends the
/// message). Once picked, the buttons collapse to the pick. The recommended choice comes first, filled, with its reason
/// under the row. Typing your own answer in the composer still works.
struct DecisionButtons: View {
    @Environment(AppStore.self) private var store
    var decision: MessageDecision
    /// The chat this message is in: where a pick is sent.
    var paneId: String
    /// The message had no text of its own: show the question as the prompt.
    var showQuestion = false

    var body: some View {
        // A pick made here shows at once, before the server's copy of the message comes back.
        let local = store.decisionPicks[decision.requestId]
        let chosen = decision.open ? local : decision.chosen ?? local
        VStack(alignment: .leading, spacing: 8) {
            if showQuestion {
                Text(decision.question).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let chosen {
                PickedChoice(label: decision.choices.first { $0.key == chosen }?.label, ownWords: chosen == "reply")
            } else if decision.open {
                FlowRow(spacing: 8) {
                    ForEach(decision.choices, id: \.key) { choice in
                        DecisionChoiceButton(choice: choice) { pick(choice) }
                    }
                }
                if let why = decision.choices.first(where: \.isRecommended)?.description {
                    HStack(spacing: 5) {
                        Image(systemName: "star.fill").font(.system(size: 9))
                        Text(why).lineLimit(2)
                    }
                    .font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                }
            } else {
                Text("Closed").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func pick(_ choice: ChatChoice) {
        store.decisionPicks[decision.requestId] = choice.key
        // Its "Needs you" card goes too; the server confirms both when the reply lands.
        store.hideOptimistically(decision.card)
        store.send(decision.reply(choice), to: paneId, showIn: paneId)
    }
}

/// One choice: the recommended one filled in the accent, the rest outlined. Its `description` is the tooltip.
struct DecisionChoiceButton: View {
    var choice: ChatChoice
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if choice.isRecommended { Image(systemName: "star.fill").font(.system(size: 9.5)) }
                Text(choice.label).font(Theme.font(12.5, .medium)).lineLimit(1)
            }
            .foregroundStyle(choice.isRecommended ? Color.white : Theme.textStrong)
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(
                Capsule().fill(choice.isRecommended ? Theme.accent.opacity(hover ? 0.9 : 1) : (hover ? Theme.ink4 : Theme.ink2))
            )
            .overlay(Capsule().strokeBorder(choice.isRecommended ? Color.clear : Theme.line))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(choice.isRecommended ? "Recommended" + (choice.description.map { ": \($0)" } ?? "") : choice.description ?? "Send “\(choice.reply ?? choice.label)”")
    }
}

/// The buttons after a pick: the one chosen, ticked.
struct PickedChoice: View {
    var label: String?
    var ownWords = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 11)).foregroundStyle(Theme.ok)
            Text(ownWords || label == nil ? "Answered in your own words" : label!)
                .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
        }
        .padding(.horizontal, 11).padding(.vertical, 5)
        .background(Capsule().fill(Theme.ink1))
        .overlay(Capsule().strokeBorder(Theme.lineFaint))
    }
}
