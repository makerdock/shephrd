import AppKit
import Foundation

/// A delivered plan/ops/answer card's buttons (`POST /attention/outcome`): Approve / Request changes, Done / Retry,
/// Got it. The server records the decision on the request, passes changes and retries to the Session, and tells the
/// Workspace agent; Approve, Done and Got it let the Session close by itself.
extension APIClient {
    func decideOutcome(id: String, decision: OutcomeDecisionKind, note: String?) async throws {
        var body: [String: String] = ["id": id, "decision": decision.rawValue]
        if let note, !note.isEmpty { body["note"] = note }
        try await raw("POST", "attention/outcome", body: body)
    }
}

extension AppStore {
    /// Sends the decision. Returns nil on success (the card goes away) or the error to show on the card.
    func decide(_ item: AttentionItem, _ decision: OutcomeDecisionKind, note: String? = nil) async -> String? {
        let text = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        if decision == .requestChanges, text?.isEmpty ?? true { return "Say what to change." }
        if demo {
            try? await Task.sleep(for: .milliseconds(500))
            dismissedAttention.insert(item.id)
            toast = "\(Self.decisionLabel(decision, item.kind)) (demo)"
            return nil
        }
        do {
            try await api.decideOutcome(id: item.id, decision: decision, note: text)
            hideOptimistically(item.id)
            await loadAttention(workspaceId: item.workspaceId)
            return nil
        } catch APIClient.APIError.http(_, let body) {
            struct E: Decodable { var error: String? }
            return (try? JSONDecoder().decode(E.self, from: Data(body.utf8)))?.error ?? body
        } catch {
            return error.localizedDescription
        }
    }

    /// The button's label for a decision on a card of `kind`.
    static func decisionLabel(_ d: OutcomeDecisionKind, _ kind: AttentionKind) -> String {
        switch d {
        case .approve: return "Approve"
        case .requestChanges: return "Request changes"
        case .done: return "Done"
        case .retry: return "Retry"
        case .acknowledge: return "Got it"
        case .approveStep: return "Approve"
        case .notNow: return "Not now"
        case .unknown: return kind.rawValue
        }
    }

    /// Puts `text` on the clipboard (an ops card's link or command) and says so.
    func copyToPasteboard(_ text: String, what: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        toast = "Copied \(what)"
    }
}
