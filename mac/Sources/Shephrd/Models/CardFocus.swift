import Foundation

/// Where a tapped Needs-you notification lands on the iPhone: the Overview's Needs-you deck, on `cardId` (nil when the
/// card was already handled). `token` is new per tap, so tapping the same notification twice still moves.
/// Foundation only, and compiled into the iOS app (mobile/project.yml) so the Mac's test target can check the decision.
struct CardFocus: Equatable {
    var workspaceId: String
    var cardId: String?
    var token = UUID()

    /// The routing decision for a notification's `cardId` against a Workspace's current Needs-you list: the card that
    /// shows it (itself, or the grouped answer card it was folded into), or nil (already handled).
    static func resolving(cardId: String, workspaceId: String, in items: [AttentionItem]) -> CardFocus {
        let item = items.first { $0.id == cardId || ($0.group ?? []).contains { $0.id == cardId } }
        return CardFocus(workspaceId: workspaceId, cardId: item?.id)
    }
}
