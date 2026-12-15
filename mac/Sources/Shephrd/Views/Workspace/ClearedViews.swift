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

    /// Every Workspace's cleared cards, newest first (the Overview's Cleared row).
    var allClearedItems: [AttentionCleared] {
        attentionCleared.values.flatMap { $0 }.sorted { $0.at > $1.at }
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
    @Environment(\.onNeedsField) private var onField
    /// nil: every Workspace's, for the Overview.
    var workspaceId: String?
    @State var open = false

    var body: some View {
        let items = workspaceId.map(store.clearedItems) ?? store.allClearedItems
        if !items.isEmpty {
            // Aqua: no filled box; a hairline-separated disclosure row in the inks of what it sits on (`NeedsInk`).
            let ink = NeedsInk(onField: onField)
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle").font(.system(size: 10.5, weight: .semibold))
                        Text("Cleared").font(Theme.font(12.5, .medium))
                        Text("\(items.count)").font(Theme.mono(11.5)).contentTransition(.numericText())
                        Spacer()
                        Image(systemName: "chevron.right").font(.system(size: 9.5, weight: .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .foregroundStyle(ink.muted)
                    .padding(.vertical, 11)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Cleared, \(items.count)")
                .accessibilityValue(open ? "expanded" : "collapsed")
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(ink.line).frame(height: 1)
                        ClearedItemRow(item: item)
                            .motionTransition(Motion.item)
                    }
                }
            }
            .overlay(alignment: .top) { Rectangle().fill(ink.line).frame(height: 1) }
            .motion(Motion.standard, value: items.map(\.id))
            .motionTransition(Motion.item)
        }
    }
}

struct ClearedItemRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.onNeedsField) private var onField
    var item: AttentionCleared

    var body: some View {
        let ink = NeedsInk(onField: onField)
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).font(Theme.font(12.5)).foregroundStyle(ink.strong).lineLimit(2)
                Text("\(item.label) · \(Fmt.agoLong(item.at))").font(Theme.font(11)).foregroundStyle(ink.muted).lineLimit(1)
            }
            Spacer(minLength: 4)
            if let pr = item.prs.last, URL(string: pr.url) != nil {
                Button("Open PR") { store.showPR(url: pr.url, workspaceId: item.workspaceId, orchestratorId: nil) }
                    .buttonStyle(.plain)
                    .font(Theme.font(11.5, .medium))
                    .foregroundStyle(onField ? Theme.onField : Theme.accent)
                    .fixedSize()
            }
        }
        .padding(.vertical, 9)
    }
}
