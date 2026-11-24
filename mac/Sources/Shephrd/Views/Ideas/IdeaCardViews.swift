import SwiftUI

// Idea cards (#90) on the Mac: the idea checklist's approval cards drawn by the Workspace feed's own `NeedsYouCard`
// (NeedsYouView.swift), whose idea branch puts `IdeaCardChoices` in place of its option buttons and `IdeaCardFooter` in
// place of Dismiss/Open. Two places show them: Overview's Needs-you sidebar (`IdeaNeedsYouGroup`, one paged card like a
// Workspace's) and the top of the idea page (`IdeaCardsBlock`, above the checklist). The logos are the card's `media`:
// thumbnails, and the full-size viewer on click (`CardMediaView`, the chat's own image views).

/// The idea card's choices: one button per option (Approve, a logo pick, Re-roll, Start…), answered with
/// `POST /api/ideas/:id/answer`. Redirect — and Request changes on the logo pick — opens a note field instead; its Send
/// answers `redirect` with the note.
struct IdeaCardChoices: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var item: AttentionItem
    var kindLabel: String
    /// The note field is open. `--render-idea-cards` starts it open, with a draft.
    @State var noting = false
    @State var note = ""
    @State private var sending: String?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle().fill(Theme.warning).frame(width: 6, height: 6)
                Text(kindLabel).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.warning).lineLimit(1)
                Spacer()
                if sending != nil { Spinner(size: 10, color: Theme.text) }
            }
            if let error {
                Text(error).font(Theme.font(11.5)).foregroundStyle(Theme.destructive).fixedSize(horizontal: false, vertical: true)
            }
            ForEach(Array(item.options.enumerated()), id: \.offset) { _, opt in
                // Redirect is the note field's button below, not a choice of its own.
                if !IdeaCards.needsNote(opt.key) {
                    Button { answer(opt.key) } label: { NeedsYouOptionLabel(option: opt) }
                        .buttonStyle(RowButtonStyle())
                        .disabled(sending != nil)
                        .help(opt.description ?? opt.label)
                }
            }
            if IdeaCards.offersNote(item) { noteRow }
        }
    }

    @ViewBuilder private var noteRow: some View {
        if noting {
            Group {
                // An AppKit-backed field doesn't draw off screen: the snapshot shows the draft as text.
                if snapshot {
                    Text(note).foregroundStyle(Theme.textStrong).frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    TextField(item.ideaItem == "brand" ? "What should the logos change?" : "What should change?", text: $note, axis: .vertical)
                        .textFieldStyle(.plain)
                        .lineLimit(2...5)
                        .onSubmit { send() }
                }
            }
            .font(Theme.font(12.5))
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink1))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
            HStack(spacing: 8) {
                Spacer()
                Button { noting = false; note = ""; error = nil } label: {
                    Text("Cancel").font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                        .padding(.horizontal, 14).padding(.vertical, 7)
                        .background(Capsule().fill(Theme.ink3))
                }
                .buttonStyle(.plain)
                Button { send() } label: {
                    HStack(spacing: 6) {
                        if sending == IdeaCards.redirect { Spinner(size: 10, color: Theme.page) }
                        Text("Send").font(Theme.font(13, .semibold))
                    }
                    .foregroundStyle(Theme.page)
                    .padding(.horizontal, 16).padding(.vertical, 7)
                    .background(Capsule().fill(Theme.textStrong))
                }
                .buttonStyle(.plain)
                .disabled(sending != nil || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        } else {
            let redirect = item.options.first { IdeaCards.needsNote($0.key) }
            Button { noting = true; error = nil } label: {
                NeedsYouOptionLabel(option: redirect ?? PromptOption(key: IdeaCards.redirect, label: IdeaCards.noteLabel(item),
                                                                     description: "Send a note back; the options are redrawn"))
            }
            .buttonStyle(RowButtonStyle())
            .disabled(sending != nil)
        }
    }

    private func answer(_ key: String) {
        guard sending == nil else { return }
        sending = key
        error = nil
        Task {
            let failed = await store.answerIdea(item, choice: key)
            sending = nil
            error = failed
        }
    }

    private func send() {
        guard sending == nil, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        sending = IdeaCards.redirect
        error = nil
        Task {
            let failed = await store.answerIdea(item, choice: IdeaCards.redirect, note: note)
            sending = nil
            if let failed { error = failed } else { noting = false; note = "" }
        }
    }
}

/// The idea card's footer: Open the idea (left out on that idea's own page). No Dismiss: the card closes when its item
/// is answered.
struct IdeaCardFooter: View {
    @Environment(AppStore.self) private var store
    var item: AttentionItem

    var body: some View {
        let onItsPage = !store.showOverview && store.selectedIdeaId != nil && store.selectedIdeaId == item.cardIdeaId
        if !onItsPage {
            HStack(spacing: 8) {
                Spacer()
                Button { store.openIdeaCard(item) } label: {
                    Text("Open idea").font(Theme.font(13, .semibold)).foregroundStyle(Theme.page)
                        .padding(.horizontal, 16).padding(.vertical, 7)
                        .background(Capsule().fill(Theme.textStrong))
                }
                .buttonStyle(.plain)
                .help("Open \(store.idea(of: item)?.name ?? "the idea")")
            }
            .padding(.horizontal, 14).padding(.bottom, 14)
        }
    }
}

/// Overview's Needs-you sidebar group for the idea cards: an "Ideas" heading over one paged card, like a Workspace's.
struct IdeaNeedsYouGroup: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let count = store.ideaCards.count
        if count > 0 {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "lightbulb").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.warning)
                        .frame(width: 18, height: 18)
                        .background(RoundedRectangle(cornerRadius: 5).fill(Theme.warning.opacity(0.14)))
                    Text("Ideas").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                    Text("\(count) waiting").font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                    Spacer(minLength: 0)
                }
                NeedsYouView(scope: IdeaCards.scope)
            }
        }
    }
}

/// The idea page's top (above the checklist): this idea's open cards, each answered in place.
struct IdeaCardsBlock: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    /// `--render-idea-cards`: the first card's note field open, with this draft.
    var note: String? = nil

    var body: some View {
        let cards = store.ideaCards(for: idea.id)
        if !cards.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(cards.enumerated()), id: \.element.id) { i, card in
                    NeedsYouCard(item: card, index: i, count: cards.count, paging: false, ideaNote: i == 0 ? note : nil)
                        .id(card.id)
                }
            }
            .frame(maxWidth: 560, alignment: .leading)
        }
    }
}
