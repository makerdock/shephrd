import SwiftUI

// Agent recovery (server recovery.ts, docs/API.md "Agent recovery"), the phone's version of the Mac's RecoveryViews: a
// card whose action failed goes to its Session once before it comes to you. The cards an agent is on arrive in the
// `attention` event's `recovering` and are listed here, counted nowhere.

/// "Agents fixing (n)" under the Needs-you deck: who is on what. Absent when nothing is being fixed.
struct RecoveringSection: View {
    @Environment(MobileStore.self) private var store
    /// One project's cards, or every project's.
    var workspaceId: String? = nil
    var showsProject = false
    @State private var open = true

    var body: some View {
        let items = store.recoveringItems(workspaceId)
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(.snappy) { open.toggle() } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "wrench.and.screwdriver").font(.footnote.weight(.semibold))
                        Text("Agents fixing (\(items.count))").font(.subheadline.weight(.medium))
                        Spacer()
                        Image(systemName: open ? "chevron.down" : "chevron.right").font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(Theme.text2)
                    .padding(.horizontal, 14).padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(Theme.line).frame(height: Theme.hairline)
                        row(item)
                    }
                }
            }
            .card(radius: Theme.Radius.group)
        }
    }

    private func row(_ item: AttentionItem) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: item.recovery?.status == .waiting ? "clock" : "wrench.and.screwdriver")
                .font(.footnote).foregroundStyle(Theme.accent)
            VStack(alignment: .leading, spacing: 3) {
                Text(AttentionCard.title(item, session: store.sessionName(item)))
                    .font(.subheadline).foregroundStyle(Theme.text).lineLimit(2)
                Text([showsProject ? store.workspace(item.workspaceId)?.displayName : nil, item.recovery?.headline].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(Theme.text3).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            if let url = item.pr.flatMap({ URL(string: $0.url) }) {
                Link("PR", destination: url).font(.subheadline.weight(.semibold)).tint(Theme.accent)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }
}

/// On a card: why it came back, what its Session tried and the step that is yours; or that it was fixed and checked.
struct RecoveryBlock: View {
    let recovery: AttentionRecovery

    var body: some View {
        switch recovery.status {
        case .needsYou:
            VStack(alignment: .leading, spacing: 6) {
                Label(recovery.headline, systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote.weight(.medium)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                if let tried = recovery.tried, tried != recovery.headline {
                    Text("Tried: \(tried)").font(.footnote).foregroundStyle(Theme.text2).lineLimit(3)
                }
                if let step = recovery.userAction, step != recovery.headline {
                    Text("You: \(step)").font(.footnote).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.needs.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        case .fixed, .fixing, .waiting:
            Label(recovery.headline, systemImage: recovery.status == .fixed ? "checkmark.circle.fill" : "wrench.and.screwdriver")
                .font(.footnote).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
        case .unknown:
            EmptyView()
        }
    }
}
