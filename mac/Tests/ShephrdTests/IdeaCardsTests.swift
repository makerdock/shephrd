import XCTest
@testable import Shephrd

/// Idea cards (#90): decoding a card as the server sends it (`ideas/pipeline.ts`), the `idea:<id>:<item>` parse, what
/// each choice answers with (`POST /api/ideas/:id/answer`), the title, and that the store files them under the "ideas"
/// scope, shows them in Overview and on their idea's page, and answers in demo mode without a server.
@MainActor
final class IdeaCardsTests: XCTestCase {
    /// The logo pick as the server emits it: 3 logos as media, 3 picks + Re-roll, Request changes as an action.
    static let brandJSON = """
    {"id":"idea:streamer-reaction-extension:brand","workspaceId":"ideas","ideaId":"streamer-reaction-extension",
     "kind":"approval","title":"Pick a logo · Streamer Reaction","summary":"1. Facecam\\n2. Side Eye\\n3. Hot Take","at":1,
     "orchestratorId":null,"paneId":null,"requestId":null,"pr":null,
     "options":[{"key":"1","label":"1: Facecam","description":null},{"key":"2","label":"2: Side Eye","description":null},
                {"key":"3","label":"3: Hot Take","description":null},{"key":"reroll","label":"Re-roll","description":"Draw again"}],
     "actions":["request-changes"],
     "media":[{"kind":"image","url":"/api/ideas/streamer-reaction-extension/files/design/brand/option-1/logo.png","caption":"1: Facecam","source":"artifact"},
              {"kind":"image","url":"/api/ideas/streamer-reaction-extension/files/design/brand/option-2/logo.png","caption":"2: Side Eye","source":"artifact"},
              {"kind":"image","url":"/api/ideas/streamer-reaction-extension/files/design/brand/option-3/logo.png","caption":"3: Hot Take","source":"artifact"}]}
    """

    private func brand() throws -> AttentionItem {
        try JSONDecoder().decode(AttentionItem.self, from: Data(Self.brandJSON.utf8))
    }

    func testDecodesTheLogoPick() throws {
        let card = try brand()
        XCTAssertTrue(card.isIdeaCard)
        XCTAssertEqual(card.cardIdeaId, "streamer-reaction-extension")
        XCTAssertEqual(card.ideaItem, "brand")
        XCTAssertEqual(card.media?.count, 3)
        XCTAssertEqual(card.options.map(\.key), ["1", "2", "3", "reroll"])
        XCTAssertTrue(IdeaCards.offersNote(card))
        XCTAssertEqual(IdeaCards.noteLabel(card), "Request changes")
    }

    func testParse() {
        XCTAssertEqual(IdeaCards.parse("idea:tiny-ledger:prd")?.ideaId, "tiny-ledger")
        XCTAssertEqual(IdeaCards.parse("idea:tiny-ledger:prd")?.item, "prd")
        XCTAssertNil(IdeaCards.parse("approval:abc"))
        XCTAssertNil(IdeaCards.parse("idea::prd"))
        XCTAssertNil(IdeaCards.parse("idea:a:b:c"))
    }

    func testAnswers() throws {
        let card = try brand()
        XCTAssertEqual(IdeaCards.answer(card, choice: "2"), IdeaAnswerRequest(item: "brand", choice: "2", note: nil))
        XCTAssertEqual(IdeaCards.answer(card, choice: "reroll"), IdeaAnswerRequest(item: "brand", choice: "reroll", note: nil))
        // A redirect needs its note; a pick never carries one.
        XCTAssertNil(IdeaCards.answer(card, choice: "redirect", note: "  "))
        XCTAssertEqual(IdeaCards.answer(card, choice: "redirect", note: " rounder "), IdeaAnswerRequest(item: "brand", choice: "redirect", note: "rounder"))
        XCTAssertEqual(IdeaCards.answer(card, choice: "1", note: "ignored")?.note, nil)
        // Not an idea card: no answer.
        var other = card
        other.ideaId = nil
        other.workspaceId = "wA"
        other.id = "approval:x"
        XCTAssertNil(IdeaCards.answer(other, choice: "1"))
    }

    func testAnswerEncodesWithoutANullNote() throws {
        let data = try JSONEncoder().encode(IdeaAnswerRequest(item: "prd", choice: "approve"))
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["item"] as? String, "prd")
        XCTAssertEqual(json["choice"] as? String, "approve")
        XCTAssertNil(json["note"])
    }

    func testTitlePutsTheIdeaFirst() throws {
        let card = try brand()
        XCTAssertEqual(IdeaCards.displayTitle(card), "Streamer Reaction: Pick a logo")
        XCTAssertEqual(IdeaCards.displayTitle(card, ideaName: "Reaction"), "Reaction: Pick a logo")
        XCTAssertEqual(IdeaCards.ideaName(card), "Streamer Reaction")
    }

    func testStoreShowsThemInOverviewAndOnTheirIdea() {
        let store = AppStore(demo: true)
        IdeaFixtures.load(into: store)
        store.setAttention(IdeaFixtures.cards(), for: IdeaCards.scope)
        XCTAssertEqual(store.ideaCards.count, 2)
        XCTAssertEqual(store.ideaCards(for: IdeaFixtures.reactionId).count, 2)
        XCTAssertTrue(store.ideaCards(for: "tiny-ledger").isEmpty)
        XCTAssertEqual(store.overviewNeedsYou.filter(\.isIdeaCard).count, 2)
        XCTAssertEqual(store.idea(of: store.ideaCards[0])?.name, "Streamer Reaction")
        // Selecting a card from Overview opens its idea.
        store.showOverview = true
        store.openOverviewItem(store.ideaCards[0])
        XCTAssertFalse(store.showOverview)
        XCTAssertEqual(store.selectedIdeaId, IdeaFixtures.reactionId)
    }

    func testDemoAnswerHidesTheCard() async {
        let store = AppStore(demo: true)
        store.setAttention(IdeaFixtures.cards(), for: IdeaCards.scope)
        let card = store.ideaCards.first { $0.ideaItem == "brand" }!
        let failed = await store.answerIdea(card, choice: "2")
        XCTAssertNil(failed)
        XCTAssertFalse(store.ideaCards.contains { $0.id == card.id })
        let noNote = await store.answerIdea(store.ideaCards[0], choice: "redirect", note: "")
        XCTAssertEqual(noNote, "Say what to change.")
    }

    func testNotificationLinkOpensTheIdea() {
        let store = AppStore(demo: true)
        IdeaFixtures.load(into: store)
        store.openAttentionLink(Links.attention(cardId: "idea:\(IdeaFixtures.reactionId):brand", workspaceId: IdeaCards.scope))
        XCTAssertEqual(store.selectedIdeaId, IdeaFixtures.reactionId)
    }
}
