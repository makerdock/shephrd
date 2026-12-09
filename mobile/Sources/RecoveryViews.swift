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
                Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "wrench.and.screwdriver").font(Theme.text(.footnote, .semibold))
                        Text("Agents fixing (\(items.count))").font(Theme.text(.subheadline, .medium)).contentTransition(.numericText())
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
                        row(item).motionTransition(Motion.item)
                    }
                }
            }
            .card(radius: Theme.Radius.card)
            // Rows come and go as cards change state on the server; the section itself fades in and out.
            .motion(value: items.map(\.id))
            .motionTransition(Motion.item)
        }
    }

    private func row(_ item: AttentionItem) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: item.recovery?.status == .waiting ? "clock" : "wrench.and.screwdriver")
                .font(Theme.text(.footnote)).foregroundStyle(Theme.accent)
            VStack(alignment: .leading, spacing: 3) {
                Text(AttentionCard.title(item, session: store.sessionName(item)))
                    .font(Theme.text(.subheadline)).foregroundStyle(Theme.text).lineLimit(2)
                Text([showsProject ? store.workspace(item.workspaceId)?.displayName : nil, item.recovery?.headline].compactMap { $0 }.joined(separator: " · "))
                    .font(Theme.text(.caption)).foregroundStyle(Theme.text3).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            if let url = item.pr.flatMap({ URL(string: $0.url) }) {
                Link("PR", destination: url).font(Theme.text(.subheadline, .semibold)).tint(Theme.accent)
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
                    .font(Theme.text(.footnote, .medium)).foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
                if let tried = recovery.tried, tried != recovery.headline {
                    Text("Tried: \(tried)").font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(3)
                }
                if let step = recovery.userAction, step != recovery.headline {
                    Text("You: \(step)").font(Theme.text(.footnote)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Aqua: a neutral inset (it was an amber wash); status colour stays small.
            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        case .fixed, .fixing, .waiting:
            Label(recovery.headline, systemImage: recovery.status == .fixed ? "checkmark.circle.fill" : "wrench.and.screwdriver")
                .font(Theme.text(.footnote)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
        case .unknown:
            EmptyView()
        }
    }
}
