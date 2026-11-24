import Foundation

extension AppStore {
    /// The hook-captured prompt a chat pane is waiting on, unless it was just answered here.
    func pendingPrompt(paneId: String) -> PendingPrompt? {
        for ws in workspaces {
            for o in ws.orchestrators {
                if let p = o.pendingPrompt, p.paneId == paneId, !answeredPrompts.contains(p.id) { return p }
            }
        }
        return nil
    }

    /// Answers a hook-captured prompt (`POST /prompts/:id/answer`): the card and the chat block go at once; a 409 (it was
    /// answered in the terminal or timed out) says so, any other failure brings them back.
    func answerPendingPrompt(_ prompt: PendingPrompt, _ answer: PendingPromptAnswer) {
        let card = "prompt:\(prompt.id)"
        if demo {
            answeredPrompts.insert(prompt.id)
            hideOptimistically(card)
            toast = "Answered (demo)"
            return
        }
        answeringPrompts.insert(prompt.id)
        Task {
            defer { answeringPrompts.remove(prompt.id) }
            do {
                try await api.answerPendingPrompt(id: prompt.id, answer: answer)
                answeredPrompts.insert(prompt.id)
                hideOptimistically(card)
            } catch APIClient.APIError.http(let status, _) where status == 409 {
                answeredPrompts.insert(prompt.id)
                hideOptimistically(card)
                toast = "It's no longer waiting: it was answered in the terminal or timed out."
            } catch {
                report(error)
            }
        }
    }
}
