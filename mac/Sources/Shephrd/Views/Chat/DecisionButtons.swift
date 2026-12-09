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
        // Aqua redesign: while it waits on you it is an aqua block (the mocks' `.ask`): the question, the choices (the
        // recommended one `onField` with aqua text, the rest quiet), the reason under them. Picked or closed it folds
        // back to one quiet line on paper.
        VStack(alignment: .leading, spacing: 8) {
            if let chosen {
                if showQuestion { question(Theme.textStrong) }
                PickedChoice(label: decision.choices.first { $0.key == chosen }?.label, ownWords: chosen == "reply")
                    .motionTransition(Motion.item)
            } else if decision.open {
                VStack(alignment: .leading, spacing: 12) {
                    if showQuestion {
                        Text(decision.question).font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.onField)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("Your call").font(Theme.font(12, .semibold)).foregroundStyle(Theme.onFieldMuted)
                    }
                    FlowRow(spacing: 6) {
                        ForEach(decision.choices, id: \.key) { choice in
                            DecisionChoiceButton(choice: choice) { pick(choice) }
                        }
                    }
                    if let why = decision.choices.first(where: \.isRecommended)?.description {
                        HStack(spacing: 5) {
                            Image(systemName: "star.fill").font(.system(size: 9))
                            Text(why).lineLimit(2)
                        }
                        .font(Theme.font(12)).foregroundStyle(Theme.onFieldMuted)
                    }
                }
                .frame(maxWidth: 620, alignment: .leading)
                .askBlock()
                .motionTransition(Motion.item)
            } else {
                if showQuestion { question(Theme.textStrong) }
                Text("Closed").font(Theme.font(12)).foregroundStyle(Theme.text)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .motion(value: chosen)
        .motion(value: decision.open)
    }

    private func question(_ color: Color) -> some View {
        Text(decision.question).font(Theme.font(13.5, .medium)).foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func pick(_ choice: ChatChoice) {
        store.decisionPicks[decision.requestId] = choice.key
        // Its "Needs you" card goes too; the server confirms both when the reply lands.
        store.hideOptimistically(decision.card)
        store.send(decision.reply(choice), to: paneId, showIn: paneId)
    }
}

/// One choice: the recommended one filled in the accent, the rest outlined. Its `description` is the tooltip.
/// Since the Aqua redesign it is read by where it sits (`EnvironmentValues.onField`): on an aqua block the recommended
/// one is `onField` with aqua text and the rest are quiet `onFieldMuted` text; off one (on paper) the recommended one
/// is ink and the rest are hairline capsules. Never white on the accent.
struct DecisionChoiceButton: View {
    var choice: ChatChoice
    var action: () -> Void
    @Environment(\.onField) private var onField

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if choice.isRecommended { Image(systemName: "star.fill").font(.system(size: 9.5)) }
                Text(choice.label)
            }
        }
        .buttonStyle(ChatButtonStyle(kind: choice.isRecommended ? (onField ? .onFieldPrimary : .ink) : (onField ? .onFieldQuiet : .outline),
                                     size: 13, horizontal: 14, vertical: 7))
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
        .padding(.horizontal, 12).padding(.vertical, 5)
        .overlay(Capsule().strokeBorder(Theme.line))
    }
}
