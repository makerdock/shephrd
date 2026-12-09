import SwiftUI

/// One closed or archived Session: its title, "closed yesterday" / "archived 2:14 PM", and Reopen or Restore.
struct ClosedSessionRow: View {
    @Environment(AppStore.self) private var store
    var entry: ListEntry
    var act: (@escaping () async throws -> Void) -> Void
    @State private var busy = false

    private var title: String {
        switch entry {
        case .live(let o): return store.plan(for: o)?.title ?? o.displayName
        case .closed(let c): return c.plan?.title ?? c.name
        }
    }

    private var harness: String {
        switch entry {
        case .live(let o): return o.harnessId
        case .closed(let c): return Harness.id(nil, kind: c.agentKind)
        }
    }

    private var selected: Bool {
        guard let ws = store.selectedWorkspace, !store.showOverview, store.selectedIdeaId == nil else { return false }
        switch entry {
        case .live(let o): return store.tabByWorkspace[ws.id] == .project(o.id)
        case .closed(let c): return store.tabByWorkspace[ws.id] == .closed(c.id)
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            Button(action: open) {
                HStack(spacing: 10) {
                    Image(systemName: entry.archivedAt != nil ? "archivebox" : "xmark.circle")
                        .font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.icon).frame(width: 14)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 5) {
                            Text(title).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                            HarnessMark(harness: harness, size: 12)
                        }
                        stamp
                    }
                    Spacer(minLength: 4)
                }
                .padding(.leading, 8).padding(.vertical, 5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(note)

            if busy {
                Spinner(size: 11).frame(width: 26, height: 26).padding(.trailing, 4)
            } else if entry.archivedAt != nil {
                ClosedRowAction(symbol: "tray.and.arrow.up", label: "Restore", help: "Restore: move it back out of Archived", action: restore)
            } else if case .closed(let c) = entry {
                ClosedRowAction(symbol: "arrow.uturn.backward", label: "Reopen", help: "Reopen: a new tab, same folder, same conversation") { reopen(c) }
            }
        }
        .frame(maxHeight: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).fill(selected ? Theme.raised : .clear))
        .motion(Motion.quick, value: selected)
        .contextMenu { menu }
    }

    @ViewBuilder private var stamp: some View {
        if let archived = entry.archivedAt {
            DoneStamp(label: "archived", at: archived, size: 11)
        } else if case .closed(let c) = entry {
            DoneStamp(label: "closed", at: c.closedAt, size: 11)
        }
    }

    /// "Closed automatically …: PR merged to main", or the title.
    private var note: String {
        guard case .closed(let c) = entry else { return title }
        return "\(c.auto ? "Closed automatically" : "Closed") \(Fmt.exact(c.closedAt)): \(c.reason)"
    }

    @ViewBuilder private var menu: some View {
        switch entry {
        case .live(let o):
            Button("Open chat") { store.openSession(o.id) }
        case .closed(let c):
            Button("Show transcript") { store.openClosed(c) }
            Button("Reopen") { reopen(c) }
        }
        if entry.archivedAt != nil {
            Button("Restore", action: restore)
        } else {
            Button("Archive") { run { try await store.api.archiveItem(entry.itemId) } }
        }
    }

    private func open() {
        switch entry {
        case .live(let o): store.openSession(o.id)
        case .closed(let c): store.openClosed(c)
        }
    }

    /// A new tab, same folder, same conversation; the window goes to it.
    private func reopen(_ c: ClosedSession) { run { try await store.reopen(c, go: true) } }

    private func restore() { run { try await store.api.unarchiveItem(entry.itemId) } }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        act { defer { busy = false }; try await work() }
    }
}
