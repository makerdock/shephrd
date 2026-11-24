import Foundation

// Snoozing a Needs-you card (docs/API.md "Snoozed cards"): `POST /attention/snooze {id, until}` hides it from Needs
// you, badges and pushes until `until`, or until the thing behind it changes; `POST /attention/unsnooze` brings it back.
// The snoozed cards arrive with every `attention` event (`snoozed`) and are listed under "Snoozed (n)".

extension APIClient {
    /// `until` is epoch milliseconds.
    func snoozeAttention(id: String, until: Double) async throws -> AttentionSnoozeResult {
        try await send(AttentionSnoozeResult.self, "POST", "attention/snooze", body: SnoozeBody(id: id, until: until))
    }

    func unsnoozeAttention(id: String) async throws {
        try await raw("POST", "attention/unsnooze", body: ["id": id])
    }

    func snoozedAttention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send(DefaultEmpty<AttentionItem>.self, "GET", "workspaces/\(workspaceId)/attention/snoozed").wrappedValue
    }

    private struct SnoozeBody: Encodable { var id: String; var until: Double }
}

extension AppStore {
    /// Snoozed cards of one Workspace, soonest to wake first.
    func snoozedItems(_ workspaceId: String) -> [AttentionItem] {
        attentionSnoozed[workspaceId] ?? []
    }

    func loadSnoozed(workspaceId: String) async {
        guard !demo else { return }
        if let items = try? await api.snoozedAttention(workspaceId) { attentionSnoozed[workspaceId] = items }
    }

    /// Snooze a card until `until`: gone from the stack at once (the server's next list confirms it), listed as snoozed.
    func snooze(_ item: AttentionItem, until: Date) {
        let ms = until.timeIntervalSince1970 * 1000
        let items = attentionItems(item.workspaceId)
        if let i = items.firstIndex(of: item), items.count > 1 {
            attentionCurrent[item.workspaceId] = items[(i + 1) % items.count].id
        }
        var snoozed = item
        snoozed.snooze = AttentionSnooze(until: ms, at: Date().timeIntervalSince1970 * 1000)
        let before = attentionSnoozed[item.workspaceId] ?? []
        attentionSnoozed[item.workspaceId] = (before.filter { $0.id != item.id } + [snoozed]).sorted { ($0.snooze?.until ?? 0) < ($1.snooze?.until ?? 0) }
        dismissedAttention.insert(item.id)
        if demo {
            attention[item.workspaceId]?.removeAll { $0.id == item.id }
            toast = "Snoozed until \(SnoozePreset.label(ms)) (demo)"
            return
        }
        Task {
            do {
                _ = try await api.snoozeAttention(id: item.id, until: ms)
                toast = "Snoozed until \(SnoozePreset.label(ms))"
            } catch {
                dismissedAttention.remove(item.id)
                attentionSnoozed[item.workspaceId] = before
                report(error)
            }
        }
    }

    /// Bring a snoozed card back now (no notification for it).
    func unsnooze(_ item: AttentionItem) {
        let before = attentionSnoozed[item.workspaceId] ?? []
        attentionSnoozed[item.workspaceId] = before.filter { $0.id != item.id }
        if demo {
            var back = item
            back.snooze = nil
            attention[item.workspaceId, default: []].insert(back, at: 0)
            attentionCurrent[item.workspaceId] = item.id
            return
        }
        Task {
            do {
                try await api.unsnoozeAttention(id: item.id)
                attentionCurrent[item.workspaceId] = item.id
            } catch {
                attentionSnoozed[item.workspaceId] = before
                report(error)
            }
        }
    }
}
