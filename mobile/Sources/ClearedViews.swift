import SwiftUI

// Cards the server took off Needs you by itself (server cleared.ts, docs/API.md "Cleared cards"): a card whose PR merged
// (every PR it covers), or a question whose request was done or cancelled. They leave the deck live with the
// `attention` event; the history comes with the same event (`cleared`) and is listed here, folded, so nothing is lost.

/// "Cleared (n)" under the Needs-you deck: folded; each card with why it went and a link to its PR. Absent when nothing
/// has cleared.
struct ClearedSection: View {
    @Environment(MobileStore.self) private var store
    /// One project's cleared cards, or every project's.
    var workspaceId: String? = nil
    var showsProject = false
    @State private var open = false

    var body: some View {
        let items = store.clearedItems(workspaceId)
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle").font(Theme.text(.footnote, .semibold))
                        Text("Cleared (\(items.count))").font(Theme.text(.subheadline, .medium)).contentTransition(.numericText())
                        Spacer()
                        // Aqua: one chevron that turns as the section opens (`Motion.standard`).
                        Image(systemName: "chevron.right").font(Theme.text(.caption, .semibold))
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .foregroundStyle(Theme.text2)
                    .padding(.horizontal, 14).padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(Theme.line).frame(height: Theme.hairline)
                        ClearedRow(item: item, showsProject: showsProject).motionTransition(Motion.item)
                    }
                }
            }
            .card(radius: Theme.Radius.card)
            // Rows come and go as cards change state on the server; the section itself fades in and out.
            .motion(value: items.map(\.id))
            .motionTransition(Motion.item)
        }
    }
}

struct ClearedRow: View {
    @Environment(MobileStore.self) private var store
    let item: AttentionCleared
    var showsProject = false

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title).font(Theme.text(.subheadline)).foregroundStyle(Theme.text).lineLimit(2)
                Text(subtitle).font(Theme.text(.caption)).foregroundStyle(Theme.text3).lineLimit(1)
            }
            Spacer(minLength: 6)
            if let pr = item.prs.last, let url = URL(string: pr.url) {
                Link("Open PR", destination: url)
                    .font(Theme.text(.subheadline, .semibold)).tint(Theme.accent)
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
