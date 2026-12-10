import SwiftUI

// Cards the server took off Needs you by itself (server cleared.ts, docs/API.md "Cleared cards"): a card whose PR merged
// (every PR it covers), or a question whose request was done or cancelled. They leave the deck live with the
// `attention` event; the history comes with the same event (`cleared`) and is listed here, folded, so nothing is lost.

/// The cleared history as its own page, reached from the inbox's ⋯ menu: each card with why it went and a link to its
/// PR. One project's cleared cards, or every project's.
struct ClearedList: View {
    @Environment(MobileStore.self) private var store
    var workspaceId: String? = nil
    var showsProject = false

    var body: some View {
        let items = store.clearedItems(workspaceId)
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(items) { item in
                    if item.id != items.first?.id { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                    ClearedRow(item: item, showsProject: showsProject)
                }
            }
            .card(radius: Theme.Radius.card)
            .padding(Theme.Space.margin)
        }
        .background(Theme.sheet)
        .navigationTitle("Cleared (\(items.count))")
        .navigationBarTitleDisplayMode(.inline)
        .overlay { if items.isEmpty { ContentUnavailableView("Nothing cleared", systemImage: "checkmark.circle") } }
    }
}

struct ClearedRow: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionCleared
    var showsProject = false

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title).font(.subheadline).foregroundStyle(Theme.text).lineLimit(2)
                Text(subtitle).font(.caption).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 6)
            if let pr = item.prs.last, let url = URL(string: pr.url) {
                Link("Open PR", destination: url)
                    .font(.subheadline.weight(.semibold)).tint(Theme.accent)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var subtitle: String {
        guard showsProject, let ws = store.workspace(item.workspaceId) else { return item.label }
        return "\(ws.displayName) · \(item.label)"
    }
}
