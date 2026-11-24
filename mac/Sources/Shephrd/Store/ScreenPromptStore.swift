import Foundation

// Screen prompts on the Mac: a Needs-you card for an agent stuck on a terminal prompt (`AttentionItem.screenPrompt`), on
// a Workspace's feed or an idea's. Answered with `POST /api/screen-prompts/:id/answer`; the server types the answer,
// re-reads the screen and says whether the agent moved on.

extension APIClient {
    /// 409 when the prompt left the screen or changed, 400 for an answer that doesn't fit it.
    func answerScreenPrompt(id: String, _ answer: ScreenPromptAnswer) async throws -> ScreenPromptAnswerResult {
        try await send(ScreenPromptAnswerResult.self, "POST", "screen-prompts/\(Self.pathSegment(id))/answer", body: answer, timeout: APIClient.slowTimeout)
    }
}

extension AppStore {
    /// Answers a card's screen prompt. Nil when the agent moved on (the card goes at once); otherwise what to show on the
    /// card: the prompt is still on its screen, it changed (the card reloads), or the error.
    func answerScreenPrompt(_ card: AttentionItem, _ answer: ScreenPromptAnswer) async -> String? {
        guard let sp = card.screenPrompt else { return "This card has no prompt to answer." }
        if demo {
            try? await Task.sleep(for: .milliseconds(400))
            dismissedAttention.insert(card.id)
            toast = "Answered (demo)"
            return nil
        }
        do {
            let out = try await api.answerScreenPrompt(id: sp.id, answer)
            await reloadCards(of: card)
            guard out.movedOn else { return "Sent, but the prompt is still on its screen. Open its terminal to look." }
            hideOptimistically(card.id)
            toast = "Answered. \(sp.agent ?? "The agent") moved on."
            return nil
        } catch APIClient.APIError.http(let status, let text) {
            if status == 409 { await reloadCards(of: card) }
            struct E: Decodable { var error: String? }
            return (try? JSONDecoder().decode(E.self, from: Data(text.utf8)))?.error ?? text
        } catch {
            return error.localizedDescription
        }
    }

    /// The feed the card is on, read again.
    private func reloadCards(of card: AttentionItem) async {
        if card.isIdeaCard { await loadIdeaCards() } else { await loadAttention(workspaceId: card.workspaceId) }
    }
}
