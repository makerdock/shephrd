import SwiftUI

/// Select: the source's projects, searched, filtered and grouped by repo, with both Select all scopes spelled out.
/// Aqua redesign: a capsule search field, capsule filters (the picked one ink), hairline rows with ink checks.
struct MoveSelectStage: View {
    @Bindable var store: MachineMoveStore
    @Environment(\.renderingSnapshot) private var rendering

    private var selection: MoveSelection { store.selection }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                TextField("Search by name or repo", text: $store.selection.search).textFieldStyle(.plain)
                    .font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                    .padding(.horizontal, 13).frame(width: 260, height: 30)
                    .overlay(Capsule().strokeBorder(Theme.line))
                Spacer()
                HStack(spacing: 4) {
                    ForEach(MoveFilter.allCases) { f in
                        Button(f.rawValue) { store.selection.filter = f }
                            .buttonStyle(FolioButtonStyle(kind: selection.filter == f ? .ink : .outline, height: 26))
                            .accessibilityAddTraits(selection.filter == f ? .isSelected : [])
                    }
                }
                .motion(Motion.quick, value: selection.filter)
            }
            HStack(spacing: 8) {
                Button(selection.selectShownLabel) { store.selection.selectAllShown() }
                    .buttonStyle(FolioButtonStyle(height: 26)).moveEnabled(!selection.selectableShown.isEmpty)
                Button(selection.selectSourceLabel(store.sourceName)) { store.selection.selectAllOnSource() }
                    .buttonStyle(FolioButtonStyle(height: 26)).moveEnabled(!selection.selectableOnSource.isEmpty)
                if !selection.selected.isEmpty {
                    Button("Clear") { store.selection.clear() }.buttonStyle(FolioButtonStyle(kind: .ghost, height: 26))
                        .motionTransition(Motion.item)
                }
            }
            .motion(Motion.standard, value: selection.selected.isEmpty)
            if selection.shown.isEmpty {
                Text(selection.rows.isEmpty ? "\(store.sourceName) has no projects." : "No project matches.")
                    .font(Theme.font(14)).foregroundStyle(Theme.text).moveCard()
                    .motionTransition(Motion.item)
            } else {
                // A lazy stack has no height of its own off screen.
                Group { if rendering { VStack(spacing: 0) { list } } else { LazyVStack(spacing: 0) { list } } }
                    .moveCard(padding: 0)
                    .motionTransition(Motion.item)
                    // Rows coming and going with the search and the filter; checks flipping.
                    .motion(Motion.standard, value: selection.shown.map(\.id))
                    .motion(Motion.quick, value: selection.selected)
            }
            MoveSpaceCard(disk: MoveDisk(storage: store.storage, exports: []), destination: store.destinationName)
            Text("Size is measured after you pick projects.").font(Theme.font(12)).foregroundStyle(Theme.text)
            HStack(spacing: 10) {
                Button("Back") { store.stage = store.projects.allSatisfy { $0.phase == .review } ? .machines : .progress }.buttonStyle(FolioButtonStyle())
                Spacer()
                Text(summary).font(Theme.font(12)).foregroundStyle(Theme.text)
                    .contentTransition(.numericText()).motion(Motion.quick, value: summary)
                Button("Review") { Task { await store.reviewSelection() } }.buttonStyle(FolioButtonStyle(kind: .ink)).moveEnabled(!selection.selected.isEmpty)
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
                Text("\(group.rows.count) projects share this repo").font(Theme.font(12)).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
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
                        Text(row.project.name).font(Theme.font(14, .semibold)).foregroundStyle(row.selectable ? Theme.textStrong : Theme.textFaint).lineLimit(1)
                        if row.project.archived { RepoBadge(text: "Archived", icon: "archivebox") }
                        if row.movedTo != nil { RepoBadge(text: "Moved", icon: "checkmark", tint: Theme.ok) }
                    }
                    if !indented, let repo = row.project.repo { Text("\(repo.owner)/\(repo.repo)").font(Theme.mono(11.5)).foregroundStyle(Theme.text).lineLimit(1) }
                    if !counts.isEmpty { Text(counts).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1) }
                    if let reason = row.reason {
                        Text(reason).font(Theme.font(12)).foregroundStyle(row.movedTo == nil ? Theme.warning : Theme.text).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, indented ? 40 : 16).padding(.trailing, 16).padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        // Not `.plain`: that one dims a disabled row, and why it is disabled has to stay readable.
        .buttonStyle(RowButtonStyle(radius: 0))
        .disabled(!row.selectable)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var counts: String {
        let p = row.project
        return [(p.openOrchestrators, "open Session"), (p.archivedItems, "archived item"), (p.pendingDecisions, "pending decision")]
            .filter { $0.0 > 0 }.map { MoveWords.count($0.0, $0.1) }.joined(separator: " · ")
    }
}

/// Aqua redesign: an ink square with a paper check when on (a dash when only some are), an outlined square when off.
struct MoveCheckbox: View {
    var on: Bool
    var some = false
    var enabled = true

    var body: some View {
        // (Was the SF Symbol squares in the accent colour; selection is ink now, never aqua.)
        let filled = on || some
        RoundedRectangle(cornerRadius: 4.5, style: .continuous)
            .fill(filled ? Theme.ink : Color.clear)
            .overlay(RoundedRectangle(cornerRadius: 4.5, style: .continuous).strokeBorder(filled ? Theme.ink : (enabled ? Theme.icon : Theme.iconFaint), lineWidth: 1.5))
            .overlay {
                if filled {
                    Image(systemName: on ? "checkmark" : "minus").font(.system(size: 9, weight: .bold)).foregroundStyle(Theme.onInk)
                        .motionTransition(Motion.item)
                }
            }
            .frame(width: 16, height: 16)
            .motion(Motion.quick, value: on)
            .motion(Motion.quick, value: some)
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
