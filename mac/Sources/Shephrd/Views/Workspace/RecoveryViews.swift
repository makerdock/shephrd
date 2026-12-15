import SwiftUI

// Agent recovery (docs/API.md "Agent recovery", server recovery.ts): a card whose action failed goes to the Session it
// came from, once, before it comes to you. While that Session is on it (or checks run) the card is in the `attention`
// event's `recovering`, listed here and counted nowhere; it comes back as a card when it is fixed or only you can act.

extension APIClient {
    func recoveringAttention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send(DefaultEmpty<AttentionItem>.self, "GET", "workspaces/\(workspaceId)/attention/recovering").wrappedValue
    }
}

extension AppStore {
    /// One Workspace's cards an agent is fixing.
    func recoveringItems(_ workspaceId: String) -> [AttentionItem] {
        attentionRecovering[workspaceId] ?? []
    }

    func loadRecovering(workspaceId: String) async {
        guard !demo else { return }
        if let items = try? await api.recoveringAttention(workspaceId) { attentionRecovering[workspaceId] = items }
    }
}

/// "Agents fixing (n)" under the stack: open by default (it is progress, not a question), one row per card with who is
/// on what and for how long. Absent when nothing is being fixed.
struct RecoveringRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.onNeedsField) private var onField
    var workspaceId: String
    @State var open = true

    var body: some View {
        let items = store.recoveringItems(workspaceId)
        if !items.isEmpty {
            // Aqua: no filled box; a hairline-separated disclosure row in the inks of what it sits on (`NeedsInk`).
            let ink = NeedsInk(onField: onField)
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(Motion.standard) { open.toggle() } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "wrench.and.screwdriver").font(.system(size: 10.5, weight: .semibold))
                        Text("Agents fixing").font(Theme.font(12.5, .medium))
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
                .accessibilityLabel("Agents fixing, \(items.count)")
                .accessibilityValue(open ? "expanded" : "collapsed")
                if open {
                    ForEach(items) { item in
                        Rectangle().fill(ink.line).frame(height: 1)
                        RecoveringItemRow(item: item)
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

struct RecoveringItemRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.onNeedsField) private var onField
    var item: AttentionItem

    var body: some View {
        let ink = NeedsInk(onField: onField)
        HStack(alignment: .top, spacing: 8) {
            Group {
                if item.recovery?.status == .fixing { Spinner(size: 10, color: onField ? Theme.onField : Theme.accent) } else {
                    Image(systemName: "clock.fill").font(.system(size: 10)).foregroundStyle(ink.muted)
                }
            }
            .frame(width: 12, height: 15)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).font(Theme.font(12.5)).foregroundStyle(ink.strong).lineLimit(2)
                if let r = item.recovery {
                    Text(r.headline).font(Theme.font(11.5)).foregroundStyle(ink.muted).lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Text([item.pr.map { "\($0.repo?.split(separator: "/").last.map(String.init) ?? "PR")#\($0.number.map(String.init) ?? "")" },
                          "started \(Fmt.agoLong(r.startedAt))"].compactMap { $0 }.joined(separator: " · "))
                        .font(Theme.font(11)).foregroundStyle(ink.muted).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            if let url = item.pr.flatMap({ URL(string: $0.url) }) {
                Button("PR") { store.showPR(url: url.absoluteString, workspaceId: item.workspaceId, orchestratorId: item.orchestratorId) }
                    .contextMenu { Button { NSWorkspace.shared.open(url) } label: { Label("Open on GitHub", systemImage: "arrow.up.right.square") } }
                    .buttonStyle(.plain).font(Theme.font(11.5, .medium)).foregroundStyle(ink.muted).fixedSize()
                    .help("Open the pull request")
            }
            if store.canOpenSession(item) {
                Button("Session") { store.openAttention(item) }
                    .buttonStyle(.plain).font(Theme.font(11.5, .semibold)).foregroundStyle(onField ? Theme.onField : Theme.accent).fixedSize()
                    .help(store.openLabel(item))
            }
        }
        .padding(.vertical, 9)
    }
}

/// On a card: the recovery that brought it back. `needsYou`: why, what the Session tried, and the one step that is
/// yours. `fixed`: one quiet line. `fixing` / `waiting` (a card that stays up for its own question): who is on it.
struct RecoveryBlock: View {
    var recovery: AttentionRecovery

    var body: some View {
        switch recovery.status {
        case .needsYou:
            VStack(alignment: .leading, spacing: 6) {
                line("exclamationmark.triangle.fill", Theme.warning, recovery.headline, strong: true)
                // A Session's own report, kept short: the whole of it is in its chat.
                if let tried = recovery.tried, tried != recovery.headline { labelled("Tried", tried, lines: 3) }
                if let step = recovery.userAction, step != recovery.headline { labelled("You", step, lines: 4) }
            }
            .padding(.horizontal, 11).padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            // Aqua: a status colour stays small (the warning icon), so the block is a hairline box, not a tinted fill.
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
        case .fixed:
            line("checkmark.circle.fill", Theme.ok, recovery.headline, strong: false)
        case .fixing, .waiting:
            line(recovery.status == .fixing ? "wrench.and.screwdriver" : "clock.fill", Theme.accent, recovery.headline, strong: false)
        case .unknown:
            EmptyView()
        }
    }

    private func line(_ icon: String, _ color: Color, _ text: String, strong: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: icon).font(.system(size: 10.5)).foregroundStyle(color)
            Text(text).font(Theme.font(12.5, strong ? .medium : .regular)).foregroundStyle(strong ? Theme.textStrong : Theme.text)
                .lineLimit(4).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func labelled(_ label: String, _ text: String, lines: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(label).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.textFaint).frame(width: 34, alignment: .leading)
            Text(text).font(Theme.font(12)).foregroundStyle(Theme.text)
                .lineLimit(lines).fixedSize(horizontal: false, vertical: true)
        }
    }
}
