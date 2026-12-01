import SwiftUI

/// Select: the source's projects, searched, filtered and grouped by repo, with both Select all scopes spelled out.
struct MoveSelectStage: View {
    @Bindable var store: MachineMoveStore
    @Environment(\.renderingSnapshot) private var rendering

    private var selection: MoveSelection { store.selection }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                TextField("Search by name or repo", text: $store.selection.search).textFieldStyle(.roundedBorder).frame(width: 260)
                Spacer()
                HStack(spacing: 4) {
                    ForEach(MoveFilter.allCases) { f in
                        Button(f.rawValue) { store.selection.filter = f }
                            .buttonStyle(QuietButtonStyle(fill: selection.filter == f ? Theme.ink5 : Theme.ink1, size: 12, horizontal: 10, vertical: 5))
                            .accessibilityAddTraits(selection.filter == f ? .isSelected : [])
                    }
                }
            }
            HStack(spacing: 8) {
                Button(selection.selectShownLabel) { store.selection.selectAllShown() }
                    .buttonStyle(QuietButtonStyle(size: 12, horizontal: 10, vertical: 5)).moveEnabled(!selection.selectableShown.isEmpty)
                Button(selection.selectSourceLabel(store.sourceName)) { store.selection.selectAllOnSource() }
                    .buttonStyle(QuietButtonStyle(size: 12, horizontal: 10, vertical: 5)).moveEnabled(!selection.selectableOnSource.isEmpty)
                if !selection.selected.isEmpty {
                    Button("Clear") { store.selection.clear() }.buttonStyle(QuietButtonStyle(fill: .clear, foreground: Theme.text, size: 12, horizontal: 8, vertical: 5))
                }
            }
            if selection.shown.isEmpty {
                Text(selection.rows.isEmpty ? "\(store.sourceName) has no projects." : "No project matches.")
                    .font(Theme.font(13)).foregroundStyle(Theme.text).moveCard()
            } else {
                // A lazy stack has no height of its own off screen.
                Group { if rendering { VStack(spacing: 0) { list } } else { LazyVStack(spacing: 0) { list } } }
                    .moveCard(padding: 0)
            }
            MoveSpaceCard(disk: MoveDisk(storage: store.storage, exports: []), destination: store.destinationName)
            Text("Size is measured after you pick projects.").font(Theme.font(12)).foregroundStyle(Theme.text)
            HStack(spacing: 10) {
                Button("Back") { store.stage = store.projects.allSatisfy { $0.phase == .review } ? .machines : .progress }.buttonStyle(QuietButtonStyle())
                Spacer()
                Text(summary).font(Theme.font(12)).foregroundStyle(Theme.text)
                Button("Review") { Task { await store.reviewSelection() } }.buttonStyle(PrimaryButtonStyle()).moveEnabled(!selection.selected.isEmpty)
            }
        }
    }

    @ViewBuilder private var list: some View {
        ForEach(selection.groups) { group in
            if group.isShared { header(group) }
            ForEach(group.rows) { row in MoveSelectRow(row: row, selected: selection.selected.contains(row.id), indented: group.isShared) { store.selection.toggle(row.id) } }
        }
    }

    private var summary: String {
        let n = selection.selected.count
        let hidden = selection.hiddenSelected
        return "\(n) selected" + (hidden > 0 ? ", \(hidden) not shown" : "")
    }

    private func header(_ group: MoveGroup) -> some View {
        let ids = Set(group.rows.filter(\.selectable).map(\.id))
        return Button { store.selection.toggle(group: group) } label: {
            HStack(spacing: 10) {
                MoveCheckbox(on: !ids.isEmpty && ids.isSubset(of: selection.selected), some: !ids.isDisjoint(with: selection.selected), enabled: !ids.isEmpty)
                Text(group.repo.map { "\($0.owner)/\($0.repo)" } ?? "").font(Theme.mono(12, .medium)).foregroundStyle(Theme.textStrong)
                Text("\(group.rows.count) projects share this repo").font(Theme.font(11.5)).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(Theme.ink1)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: 0))
        .disabled(ids.isEmpty)
    }
}

private struct MoveSelectRow: View {
    var row: MoveRow
    var selected: Bool
    var indented: Bool
    var toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(alignment: .top, spacing: 10) {
                MoveCheckbox(on: selected, enabled: row.selectable).padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(row.project.name).font(Theme.font(13, .medium)).foregroundStyle(row.selectable ? Theme.textStrong : Theme.textFaint).lineLimit(1)
                        if row.project.archived { RepoBadge(text: "Archived", icon: "archivebox") }
                        if row.movedTo != nil { RepoBadge(text: "Moved", icon: "checkmark", tint: Theme.ok) }
                    }
                    if !indented, let repo = row.project.repo { Text("\(repo.owner)/\(repo.repo)").font(Theme.mono(11.5)).foregroundStyle(Theme.text).lineLimit(1) }
                    if !counts.isEmpty { Text(counts).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1) }
                    if let reason = row.reason {
                        Text(reason).font(Theme.font(11.5)).foregroundStyle(row.movedTo == nil ? Theme.warning : Theme.text).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, indented ? 32 : 12).padding(.trailing, 12).padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        // Not `.plain`: that one dims a disabled row, and why it is disabled has to stay readable.
        .buttonStyle(RowButtonStyle(radius: 0))
        .disabled(!row.selectable)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var counts: String {
        let p = row.project
        return [(p.openOrchestrators, "open Session"), (p.archivedItems, "archived item"), (p.pendingDecisions, "pending decision")]
            .filter { $0.0 > 0 }.map { MoveWords.count($0.0, $0.1) }.joined(separator: " · ")
    }
}

struct MoveCheckbox: View {
    var on: Bool
    var some = false
    var enabled = true

    var body: some View {
        Image(systemName: on ? "checkmark.square.fill" : (some ? "minus.square.fill" : "square")).font(.system(size: 14))
            .foregroundStyle(on || some ? Theme.accent : (enabled ? Theme.icon : Theme.iconFaint))
            .accessibilityHidden(true)
    }
}

enum MoveWords {
    static func count(_ n: Int, _ one: String) -> String { "\(n) \(one)\(n == 1 ? "" : "s")" }

    static func scanned(_ p: MoveProject) -> String? {
        guard let at = p.checkedAt ?? p.export?.createdAt else { return nil }
        let when = Date(timeIntervalSince1970: at / 1000).formatted(.relative(presentation: .named))
        return p.checkedAt == nil ? "Scanned \(when)" : "Checked \(when)"
    }
}
