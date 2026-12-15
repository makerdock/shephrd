import SwiftUI

/// A Session's own "Needs you" bar, at the top of the Project page's detail column: the aqua field with the
/// Workspace column's card (`NeedsYouCard`) for the cards this tab's agent raised (`AttentionItem.orchestratorId`).
/// It slides in from the right edge when the first one arrives and out when none remain; with none it draws nothing.
/// The same `AttentionItem`s as the Workspace's column and the Overview: answering one here clears it everywhere.
struct SessionNeedsYouBar: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var orchestratorId: String
    /// The card shown, by id (the pager); the first when nil. Kept through arrivals and departures by
    /// `NeedsKeyboard.settle`, the same rule as the Workspace column.
    @State private var currentId: String?

    var body: some View {
        let items = store.attentionItems(workspaceId).filter { $0.orchestratorId == orchestratorId }
        VStack(spacing: 0) {
            if !items.isEmpty {
                let index = items.firstIndex { $0.id == currentId } ?? 0
                field(items, index: index)
                    .padding(.top, 20)
                    .motionTransition(Motion.panel(.trailing))
            }
        }
        .motion(Motion.page, value: items.isEmpty)
        .motion(Motion.standard, value: items.map(\.id))
        .onChange(of: items.map(\.id)) { old, new in
            currentId = NeedsKeyboard.settle(current: currentId, before: old, after: new)
        }
    }

    private func field(_ items: [AttentionItem], index: Int) -> some View {
        let ink = NeedsInk(onField: true)
        let item = items[index]
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("\(items.count)").font(Theme.font(34, .bold)).tracking(-1.5).monospacedDigit()
                    .foregroundStyle(ink.strong).contentTransition(.numericText())
                Text(items.count == 1 ? "needs you" : "need you").font(Theme.font(16, .bold)).tracking(-0.4)
                    .foregroundStyle(ink.strong)
                Spacer(minLength: 0)
                if items.count > 1 {
                    pager("chevron.left", "Previous") { page(items, index, -1) }
                    Text("\(index + 1)/\(items.count)").font(Theme.font(12)).foregroundStyle(ink.muted).monospacedDigit()
                    pager("chevron.right", "Next") { page(items, index, 1) }
                }
            }
            NeedsYouCard(item: item, index: index, count: items.count, titled: false, paging: false, showsPager: false)
                .id(item.id)
                .motionTransition(Motion.item)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.field, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .environment(\.onNeedsField, true)
    }

    private func pager(_ symbol: String, _ help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11, weight: .bold)).foregroundStyle(NeedsInk(onField: true).strong)
                .frame(width: 24, height: 24).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(help).accessibilityLabel(help)
    }

    private func page(_ items: [AttentionItem], _ index: Int, _ delta: Int) {
        withAnimation(Motion.standard) { currentId = items[(index + delta + items.count) % items.count].id }
    }
}
