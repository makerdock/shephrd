import Foundation

// Idea cards (#90) on the Mac: the idea checklist's approval cards (`IdeaCards` in Models/IdeaCards.swift) live in
// `attention` under the scope "ideas", like a Workspace's feed — the SSE `attention` event already lands there
// (`AppStore.apply`), `GET /attention/ideas` fills it on every (re)connect. Overview's Needs-you sidebar shows them as
// one more group (`IdeaNeedsYouGroup`), the idea page at its top (`IdeaCardsBlock`); both draw the Workspace cards'
// `NeedsYouCard`, whose idea branch answers through `answerIdea`.

extension APIClient {
    /// `GET /attention/ideas`: the open idea cards, newest first.
    func ideaAttention() async throws -> [AttentionItem] {
        try await send(DefaultEmpty<AttentionItem>.self, "GET", "attention/ideas").wrappedValue
    }

    /// `POST /ideas/:id/answer`: an answer on one of its cards. 409 when the item's state no longer allows it.
    func answerIdea(id: String, _ answer: IdeaAnswerRequest) async throws {
        try await raw("POST", "ideas/\(Self.pathSegment(id))/answer", body: answer, timeout: APIClient.slowTimeout)
    }
}

extension AppStore {
    /// Every open idea card (minus what was just answered here), newest first.
    var ideaCards: [AttentionItem] { attentionItems(IdeaCards.scope).sorted { $0.at > $1.at } }

    /// One idea's open cards (the idea page's top).
    func ideaCards(for ideaId: String) -> [AttentionItem] { ideaCards.filter { $0.cardIdeaId == ideaId } }

    /// The idea a card belongs to, when the list has it.
    func idea(of card: AttentionItem) -> Idea? { card.cardIdeaId.flatMap { id in ideas.first { $0.id == id } } }

    /// `GET /attention/ideas` on every (re)connect: the `attention` event only says what changed while the stream was up.
    func loadIdeaCards() async {
        guard !demo else { return }
        let generation = serverGeneration
        do {
            let items = try await api.ideaAttention()
            guard generation == serverGeneration else { return }
            recordSkipped(type: "GET /attention/ideas")
            setAttention(items, for: IdeaCards.scope)
        } catch {
            // An older server has no idea cards (404), or it is offline: nothing to show.
            if attention[IdeaCards.scope] == nil { attention[IdeaCards.scope] = [] }
        }
    }

    /// A choice on an idea card (`POST /ideas/:id/answer`). The card hides at once; returns nil on success or the error
    /// to show on the card (the card comes back).
    func answerIdea(_ card: AttentionItem, choice: String, note: String? = nil) async -> String? {
        guard let ideaId = card.cardIdeaId, let body = IdeaCards.answer(card, choice: choice, note: note) else {
            return IdeaCards.needsNote(choice) ? "Say what to change." : "Not an idea card."
        }
        let label = card.options.first { $0.key == choice }?.label ?? (IdeaCards.needsNote(choice) ? "Your note" : choice)
        if demo {
            try? await Task.sleep(for: .milliseconds(400))
            dismissedAttention.insert(card.id)
            toast = "\(label) (demo)"
            return nil
        }
        hideOptimistically(card.id)
        do {
            try await api.answerIdea(id: ideaId, body)
            toast = IdeaCards.needsNote(choice) ? "Sent your note" : "Answered “\(label)”"
            await loadIdeaCards()
            return nil
        } catch APIClient.APIError.http(let status, let text) {
            unhide(card.id)
            if status == 409 { await loadIdeaCards() }
            struct E: Decodable { var error: String? }
            return (try? JSONDecoder().decode(E.self, from: Data(text.utf8)))?.error ?? text
        } catch {
            unhide(card.id)
            return error.localizedDescription
        }
    }

    /// An action on an idea's checklist outside any card (the steps run on their own; review is optional): `rerun` a
    /// finished or failed step, `mockups` once Screens is done, `1`/`2`/`3` to switch the brand. Returns nil on success
    /// or the server's reason (409 when the step's state no longer allows it).
    @discardableResult
    func ideaStep(_ ideaId: String, item: IdeaItemId, choice: String, done: String) async -> String? {
        if demo {
            toast = "\(done) (demo)"
            return nil
        }
        do {
            try await api.answerIdea(id: ideaId, IdeaAnswerRequest(item: item.rawValue, choice: choice))
            toast = done
            return nil
        } catch APIClient.APIError.http(_, let text) {
            struct E: Decodable { var error: String? }
            let why = (try? JSONDecoder().decode(E.self, from: Data(text.utf8)))?.error ?? text
            toast = why
            return why
        } catch {
            toast = error.localizedDescription
            return error.localizedDescription
        }
    }

    /// A card's Open, a click on its summary, and a notification click: the idea's page.
    func openIdeaCard(_ card: AttentionItem) {
        guard let id = card.cardIdeaId else { return }
        openIdea(id)
    }
}
