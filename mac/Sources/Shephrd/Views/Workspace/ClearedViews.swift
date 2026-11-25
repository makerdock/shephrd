import SwiftUI

// Cards the server took off Needs you by itself (docs/API.md "Cleared cards", server cleared.ts): a card whose PR
// merged (every PR it covers), or a question whose request was done or cancelled. They leave live with the `attention`
// event, so nothing waits on a Dismiss; the history arrives with the same event (`cleared`) and is listed here, under
// "Cleared (n)", so nothing is lost. `GET /workspaces/:id/attention/cleared` gives it on load.

extension APIClient {
    func clearedAttention(_ workspaceId: String) async throws -> [AttentionCleared] {
        try await send(DefaultEmpty<AttentionCleared>.self, "GET", "workspaces/\(workspaceId)/attention/cleared").wrappedValue
    }
}

extension AppStore {
    /// One Workspace's cleared cards, newest first.
    func clearedItems(_ workspaceId: String) -> [AttentionCleared] {
        attentionCleared[workspaceId] ?? []
    }

    func loadCleared(workspaceId: String) async {
        guard !demo else { return }
        if let items = try? await api.clearedAttention(workspaceId) { attentionCleared[workspaceId] = items }
    }
}

/// "Cleared (n)" under the stack: collapsed by default; each cleared card with why it went ("Merged #155 ·
/// auto-dismissed"), when, and a link to its PR. Absent when nothing has cleared.
struct ClearedRow: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    @State var open = false

    var body: some View {
        let items = store.clearedItems(workspaceId)
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(.easeOut(duration: 0.15)) { open.toggle() } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle").font(.system(size: 10.5, weight: .semibold))
                        Text("Cleared (\(items.count))").font(Theme.font(12.5, .medium))
                        Spacer()
                        Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 9.5, weight: .semibold))
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(Theme.lineFaint).frame(height: 1)
                        ClearedItemRow(item: item)
                    }
                }
            }
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.ink1))
        }
    }
}

struct ClearedItemRow: View {
    var item: AttentionCleared

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).lineLimit(2)
                Text("\(item.label) · \(Fmt.agoLong(item.at))").font(Theme.font(11)).foregroundStyle(Theme.textFaint).lineLimit(1)
            }
            Spacer(minLength: 4)
            if let pr = item.prs.last, let url = URL(string: pr.url) {
                Link("Open PR", destination: url)
                    .buttonStyle(.plain)
                    .font(Theme.font(11.5, .medium))
                    .foregroundStyle(Theme.accent)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
    }
}
