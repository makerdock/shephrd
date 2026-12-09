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
                    .motionTransition(Motion.item)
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
        // An error appearing, the spinner while an answer is sent.
        .motion(Motion.standard, value: error)
        .motion(Motion.quick, value: sending)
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
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.page))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
            .motionTransition(Motion.item)
            // Aqua redesign: Cancel is an outlined capsule, Send the primary ink one.
            HStack(spacing: 6) {
                Spacer()
                Button("Cancel") { withAnimation(Motion.standard) { noting = false; note = ""; error = nil } }
                    .buttonStyle(PageCapsuleStyle())
                Button { send() } label: {
                    HStack(spacing: 6) {
                        if sending == IdeaCards.redirect { Spinner(size: 10, color: Theme.onInk) }
                        Text("Send")
                    }
                }
                .buttonStyle(PageCapsuleStyle(kind: .ink))
                .disabled(sending != nil || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .motionTransition(Motion.item)
        } else {
            let redirect = item.options.first { IdeaCards.needsNote($0.key) }
            Button { withAnimation(Motion.standard) { noting = true; error = nil } } label: {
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
                // Aqua redesign: the card's primary button, an ink capsule.
                Button("Open idea") { store.openIdeaCard(item) }
                .buttonStyle(PageCapsuleStyle(kind: .ink, height: 34, horizontal: 16))
                .help("Open \(store.idea(of: item)?.name ?? "the idea")")
            }
            .padding(.horizontal, 14).padding(.bottom, 14)
        }
    }
}

/// Overview's Needs-you sidebar group for the idea cards: an "Ideas" heading over one paged card, like a Workspace's.
/// Aqua redesign: its heading is the mock's `.fld .grp`, like the Supervisor's and This Mac's groups beside it
/// (`NeedsYouDock.swift`): the name bold and tight, "N waiting" quietly, in the field's inks when the bar is the aqua
/// field (`\.onNeedsField`), else in the page's. No glyph, no tint.
struct IdeaNeedsYouGroup: View {
    @Environment(AppStore.self) private var store
    @Environment(\.onNeedsField) private var onField

    var body: some View {
        let count = store.ideaCards.count
        if count > 0 {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Ideas").font(Theme.font(18, .bold)).tracking(-0.5)
                        .foregroundStyle(onField ? Theme.onField : Theme.textStrong)
                    Text("\(count) waiting").font(Theme.font(12)).foregroundStyle(onField ? Theme.onFieldMuted : Theme.text)
                        .contentTransition(.numericText())
                    Spacer(minLength: 0)
                }
                .motion(Motion.quick, value: count)
                NeedsYouView(scope: IdeaCards.scope)
            }
            .motionTransition(Motion.item)
        }
    }
}

/// The idea page's top (above the checklist): this idea's open cards, each answered in place.
struct IdeaCardsBlock: View {
    @Environment(AppStore.self) private var store
    var idea: Idea
    /// `--render-idea-cards`: the first card's note field open, with this draft.
    var note: String? = nil
    /// Aqua redesign: false leaves out the cards of a checklist step, which that step's aqua block answers
    /// (`IdeaStepAsk`), so the page asks each thing once. True (the default) shows every card, as before.
    var inChecklist = true

    var body: some View {
        let stepIds = Set(idea.items.map(\.id.rawValue))
        let cards = store.ideaCards(for: idea.id).filter { inChecklist || !($0.ideaItem.map(stepIds.contains) ?? false) }
        Group {
            if !cards.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(cards.enumerated()), id: \.element.id) { i, card in
                        NeedsYouCard(item: card, index: i, count: cards.count, paging: false, ideaNote: i == 0 ? note : nil)
                            .id(card.id)
                            .motionTransition(Motion.item)
                    }
                }
                .frame(maxWidth: 560, alignment: .leading)
                .motionTransition(Motion.item)
            }
        }
        // A card arriving, and leaving once it is answered.
        .motion(Motion.standard, value: cards.map(\.id))
    }
}

/// A checklist step's open card (#90), answered inside the step's aqua block (the mock's `.opts` and `.acts`): its
/// choices as paper tiles, the picked one under a clear ink ring that slides from tile to tile, a primary ink button
/// that sends the pick ("Use Night desk", or the choice's own words), and the quiet rest: the logo pick's Re-roll as
/// "Ask for three more", and Redirect / Request changes, which open a note field. Same answers as the card
/// (`AppStore.answerIdea`, `POST /api/ideas/:id/answer`).
struct IdeaStepAsk: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var card: AttentionItem
    /// The logo directions, matched to the choices by number, for the brand step's tiles.
    var brandOptions: [IdeaBrandOption] = []
    /// The direction to start on (the recommended one).
    var brandChoice: Int? = nil
    @State private var picked: String?
    @State private var noting = false
    @State private var note = ""
    @State private var sending: String?
    @State private var error: String?
    @Namespace private var ring

    private var isBrand: Bool { card.ideaItem == IdeaItemId.brand.rawValue }

    /// The choices drawn as tiles: a logo pick's numbered directions, else every choice that is not the note.
    private var tiles: [PromptOption] {
        let plain = card.options.filter { !IdeaCards.needsNote($0.key) }
        guard isBrand else { return plain }
        let numbered = plain.filter { Int($0.key) != nil }
        return numbered.isEmpty ? plain : numbered
    }

    /// What is left for the quiet buttons: a logo pick's Re-roll.
    private var others: [PromptOption] {
        let shown = Set(tiles.map(\.key))
        return card.options.filter { !IdeaCards.needsNote($0.key) && !shown.contains($0.key) }
    }

    private var current: PromptOption? {
        tiles.first { $0.key == picked } ?? tiles.first { $0.key == brandChoice.map(String.init) } ?? tiles.first
    }

    private func brand(_ option: PromptOption) -> IdeaBrandOption? {
        isBrand ? Int(option.key).flatMap { n in brandOptions.first { $0.n == n } } : nil
    }

    /// "Night desk" from the brand option, else the choice's label without its "1: " prefix.
    private func name(_ option: PromptOption) -> String {
        if let b = brand(option) { return b.name }
        guard isBrand, let r = option.label.range(of: ": ") else { return option.label }
        return String(option.label[r.upperBound...])
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !tiles.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 8, alignment: .top)], alignment: .leading, spacing: 8) {
                    ForEach(tiles, id: \.key) { option in tile(option) }
                }
            }
            if let error {
                Text(error).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.onField)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
            if noting { noteField.motionTransition(Motion.item) } else { actions.motionTransition(Motion.item) }
        }
        .motion(Motion.standard, value: noting)
        .motion(Motion.standard, value: error)
        .motion(Motion.quick, value: sending)
    }

    private func tile(_ option: PromptOption) -> some View {
        let selected = option.key == current?.key
        let b = brand(option)
        return Button {
            withAnimation(reduceMotion ? Motion.reduced : Motion.standard) { picked = option.key }
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                if isBrand {
                    // The direction's swatch: its logo when there is one, else its first palette colour.
                    ZStack {
                        RoundedRectangle(cornerRadius: 7).fill(b?.palette.first.flatMap { IdeaBrandCard.color($0.hex) } ?? Theme.canvas)
                        if let url = b?.logoUrl, let image = store.ideaImage(url) {
                            Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).padding(4)
                        }
                    }
                    .frame(height: 44)
                    .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Theme.edge))
                    .padding(.bottom, 9)
                }
                Text(name(option)).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                if let d = b.map(\.tagline).flatMap({ $0.isEmpty ? nil : $0 }) ?? option.description {
                    Text(d).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 1)
                }
            }
            .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.page))
            .overlay {
                if selected {
                    // `box-shadow: 0 0 0 2.5px var(--on)`: the ring sits just outside the tile.
                    RoundedRectangle(cornerRadius: 14.5).strokeBorder(Theme.onField, lineWidth: 2.5).padding(-2.5)
                        .matchedGeometryEffect(id: "picked", in: ring)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(IdeaThumbButtonStyle())
        .disabled(sending != nil)
        .help(option.description ?? option.label)
        .accessibilityLabel(name(option))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var actions: some View {
        FlowRow(spacing: 6) {
            if let current {
                Button { answer(current.key) } label: {
                    HStack(spacing: 6) {
                        if sending == current.key { Spinner(size: 10, color: Theme.field) }
                        Text(isBrand ? "Use \(name(current))" : current.label).contentTransition(.opacity)
                    }
                }
                .buttonStyle(PageCapsuleStyle(kind: .onField, height: 38, horizontal: 20))
                .disabled(sending != nil)
                .help(current.description ?? current.label)
            }
            ForEach(others, id: \.key) { option in
                Button(isBrand && option.key == "reroll" ? "Ask for three more" : option.label) { answer(option.key) }
                    .buttonStyle(PageCapsuleStyle(kind: .quietOnField, height: 38, horizontal: 14))
                    .disabled(sending != nil)
                    .help(option.description ?? option.label)
            }
            if IdeaCards.offersNote(card) {
                Button(IdeaCards.noteLabel(card)) { withAnimation(Motion.standard) { noting = true; error = nil } }
                    .buttonStyle(PageCapsuleStyle(kind: .quietOnField, height: 38, horizontal: 14))
                    .disabled(sending != nil)
                    .help("Send a note back; the options are redrawn")
            }
        }
    }

    @ViewBuilder private var noteField: some View {
        VStack(alignment: .leading, spacing: 10) {
            Group {
                // An AppKit-backed field doesn't draw off screen: the snapshot shows the draft as text.
                if snapshot {
                    Text(note).foregroundStyle(Theme.textStrong).frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    TextField(isBrand ? "What should the logos change?" : "What should change?", text: $note, axis: .vertical)
                        .textFieldStyle(.plain)
                        .foregroundStyle(Theme.textStrong)
                        .lineLimit(2...5)
                        .onSubmit { send() }
                }
            }
            .font(Theme.font(13))
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.page))
            HStack(spacing: 6) {
                Button { send() } label: {
                    HStack(spacing: 6) {
                        if sending == IdeaCards.redirect { Spinner(size: 10, color: Theme.field) }
                        Text("Send")
                    }
                }
                .buttonStyle(PageCapsuleStyle(kind: .onField, height: 38, horizontal: 20))
                .disabled(sending != nil || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Cancel") { withAnimation(Motion.standard) { noting = false; note = ""; error = nil } }
                    .buttonStyle(PageCapsuleStyle(kind: .quietOnField, height: 38, horizontal: 14))
            }
        }
    }

    private func answer(_ key: String) {
        guard sending == nil else { return }
        sending = key
        error = nil
        Task {
            let failed = await store.answerIdea(card, choice: key)
            sending = nil
            error = failed
        }
    }

    private func send() {
        guard sending == nil, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        sending = IdeaCards.redirect
        error = nil
        Task {
            let failed = await store.answerIdea(card, choice: IdeaCards.redirect, note: note)
            sending = nil
            if let failed { error = failed } else { noting = false; note = "" }
        }
    }
}
