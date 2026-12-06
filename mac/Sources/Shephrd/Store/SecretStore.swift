import Foundation

extension AppStore {
    /// Saves a pasted secret, or cancels the request (`value` nil), with `POST /secrets/:id/answer`. The value is only in
    /// the request body: never stored, logged or shown. Returns nil when done (the card goes at once), else what went
    /// wrong to show on the card (a 409 hides it too: the agent stopped waiting).
    func answerSecret(_ request: SecretRequest, value: String?) async -> String? {
        let card = "vault:\(request.id)"
        if demo {
            hideOptimistically(card)
            toast = value == nil ? "Cancelled (demo)" : "Saved \(request.name) (demo)"
            return nil
        }
        savingSecrets.insert(request.id)
        defer { savingSecrets.remove(request.id) }
        do {
            try await api.answerSecret(id: request.id, answer: value.map { SecretAnswer(value: $0) } ?? SecretAnswer(cancel: true))
            hideOptimistically(card)
            if value != nil { toast = "Saved \(request.name) to \(request.displayTarget)" }
            return nil
        } catch APIClient.APIError.http(let status, let body) {
            if status == 409 {
                hideOptimistically(card)
                toast = "The agent is no longer waiting for \(request.name)."
                return nil
            }
            return Self.errorText(body) ?? "Couldn't save (HTTP \(status))."
        } catch {
            return error.localizedDescription
        }
    }

    /// Uploads the file for a `file` card. Same outcomes as `answerSecret`: nil when done, else the line to show on the card.
    func answerSecretFile(_ request: SecretRequest, filename: String, data: Data) async -> String? {
        let card = "vault:\(request.id)"
        if demo {
            hideOptimistically(card)
            toast = "Saved \(request.name) (demo)"
            return nil
        }
        savingSecrets.insert(request.id)
        defer { savingSecrets.remove(request.id) }
        do {
            try await api.answerSecretFile(id: request.id, filename: filename, data: data)
            hideOptimistically(card)
            toast = "Saved \(request.name) to \(request.displayTarget)"
            return nil
        } catch APIClient.APIError.http(let status, let body) {
            if status == 409 {
                hideOptimistically(card)
                toast = "The agent is no longer waiting for \(request.name)."
                return nil
            }
            return Self.errorText(body) ?? "Couldn't upload (HTTP \(status))."
        } catch {
            return error.localizedDescription
        }
    }

    /// The server's `{error}` text from an error body.
    static func errorText(_ body: String) -> String? {
        guard let data = body.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj["error"] as? String
    }
}
